import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { resetRepoRootCache } from "../../dist/repo.js";
import { createNode } from "../../dist/tools/nodes.js";
import { validateDeployment } from "../../dist/tools/validation.js";
import { createWorkflow, updateWorkflowNode } from "../../dist/tools/workflows.js";

let tempRepo;
let workflowFolder;

before(async () => {
  tempRepo = await mkdtemp(path.join(tmpdir(), "bs-validation-"));
  await mkdir(path.join(tempRepo, "nodes"), { recursive: true });
  await mkdir(path.join(tempRepo, "workflows"), { recursive: true });
  await mkdir(path.join(tempRepo, "flow-id-to-label"), { recursive: true });
  process.env.BUILDSHIP_REPO = tempRepo;
  resetRepoRootCache();

  await createNode({
    id: "validated-node",
    label: "Validated Node",
    inputs: { value: { type: "string" } },
    required: ["value"],
    output: { type: "string" },
    mainTs:
      "export default async function ({ value }: NodeInputs): Promise<NodeOutput> {\n  return value;\n}\n",
  });
  const workflow = await createWorkflow({
    name: "validated workflow",
    inputs: { value: { type: "string" } },
    nodes: [
      {
        nodeId: "validated-node",
        values: { value: { _$keys_: ["inputs", "value"] } },
      },
    ],
  });
  workflowFolder = workflow.folder;
});

after(async () => {
  await rm(tempRepo, { recursive: true, force: true });
});

async function sampleTriggers() {
  const { folder, triggerId } = await createWorkflow({ name: "Sample report", nodes: [] });
  const dir = path.join(tempRepo, "workflows", folder);
  const load = async (name) => JSON.parse(await readFile(path.join(dir, name), "utf8"));
  const save = (name, value) => writeFile(path.join(dir, name), JSON.stringify(value));
  const [rest] = await load("triggers.json");
  const id = randomUUID();
  const slug = "morning-report";
  const meta = await load("meta.json");
  const schema = await load("schema.json");
  meta.nodeIdToLabel[id] = slug;
  schema.nodeValues[id] = { "config.schedule": "0 9 * * *", "config.timeZone": "Etc/UTC" };
  const config = {
    id,
    type: "schedule",
    _libRef: { libNodeRefId: "@buildship/schedule-cron", isDirty: true },
    config: { type: "object", properties: {} },
    data: { type: "object", properties: {} },
    dependencies: {},
    lifeCycleFunctions: ["onExecution"],
    meta: { name: "Schedule" },
  };
  const base = `triggers/${slug}`;
  await mkdir(path.join(dir, base), { recursive: true });
  await save("triggers.json", [rest, { id }]);
  await save("schema.json", schema);
  await save("meta.json", meta);
  await save(`${base}/config.json`, config);
  await writeFile(
    path.join(dir, base, "main.ts"),
    "export default { onExecution: async () => ({}) };",
  );
  const validate = () => validateDeployment({ workflow: { folder } });
  return { dir, id, triggerId, meta, rest, base, schema, config, save, validate };
}

describe("validate_deployment", () => {
  it("validates a node, workflow, and complete repository", async () => {
    const node = await validateDeployment({ node: { id: "validated-node" } });
    const workflow = await validateDeployment({ workflow: { folder: workflowFolder } });
    const all = await validateDeployment({ all: true });
    assert.equal(node.valid, true);
    assert.equal(workflow.valid, true);
    assert.equal(all.valid, true);
    assert.ok(all.checked.includes("node:validated-node@1.0.0"));
    assert.ok(all.checked.includes(`workflow:${workflowFolder}`));
  });

  it("reads mixed trigger layouts without rewriting the workflow or requiring a library for custom triggers", async () => {
    const { dir, rest, id, base, config, save, validate } = await sampleTriggers();
    assert.deepEqual((await validate()).errors, []);
    delete config._libRef;
    config.type = "webhook";
    await save(`${base}/config.json`, config);
    assert.deepEqual((await validate()).errors, []);
    assert.deepEqual(JSON.parse(await readFile(path.join(dir, "triggers.json"), "utf8")), [
      rest,
      { id },
    ]);
  });

  it("warns when a customised library trigger is still inline", async () => {
    const { rest, id, save, validate } = await sampleTriggers();
    rest._libRef.isDirty = true;
    await save("triggers.json", [rest, { id }]);
    const result = await validate();
    assert.equal(result.valid, true);
    assert.match(result.warnings[0].message, /own folder/);
  });

  it("rejects missing or unsafe folder mappings and inconsistent trigger configs", async () => {
    const { id, meta, base, config, save, validate } = await sampleTriggers();
    for (const slug of [undefined, "..", "../elsewhere", "nested/folder", "nested\\folder"]) {
      await save("meta.json", { ...meta, nodeIdToLabel: { ...meta.nodeIdToLabel, [id]: slug } });
      assert.match((await validate()).errors[0].message, /nodeIdToLabel/);
    }
    await save("meta.json", meta);
    await save(`${base}/config.json`, { ...config, id: randomUUID() });
    assert.match((await validate()).errors[0].message, /same ID/);
    await save(`${base}/config.json`, { ...config, type: undefined });
    assert.match((await validate()).errors[0].message, /trigger type/);
    for (const isDirty of [undefined, false, "true"]) {
      await save(`${base}/config.json`, {
        ...config,
        isDirty: true,
        _libRef: { ...config._libRef, isDirty },
      });
      assert.match((await validate()).errors[0].message, /_libRef\.isDirty/);
    }
  });

  it("requires the folder handler and config and never fills gaps in partially inline entries", async () => {
    const { dir, rest, id, base, save, validate } = await sampleTriggers();
    await save("triggers.json", [rest, { id, type: "schedule" }]);
    assert.ok((await validate()).errors.some((e) => e.message.includes("onExecution")));
    await save("triggers.json", [rest, { id }]);
    await writeFile(path.join(dir, base, "main.ts"), "export default {}");
    assert.match((await validate()).errors[0].message, /onExecution/);
    await rm(path.join(dir, base, "main.ts"));
    assert.match((await validate()).errors[0].message, /main\.ts/);
    await rm(path.join(dir, base, "config.json"));
    assert.match((await validate()).errors[0].message, /config\.json/);
  });

  it("persists valid folder REST overrides and rolls back invalid settings", async () => {
    const { dir, rest, triggerId, id, meta, schema, save, validate } = await sampleTriggers();
    const folder = `triggers/${meta.nodeIdToLabel[triggerId]}`;
    await mkdir(path.join(dir, folder));
    const { script, ...config } = rest;
    config._libRef.isDirty = true;
    config.config.properties.path.default = "/template";
    config.config.properties.method.default = "GET";
    await save(`${folder}/config.json`, config);
    await writeFile(path.join(dir, folder, "main.ts"), script);
    await save("triggers.json", [{ id: triggerId }, { id }]);
    schema.nodeValues[triggerId]["config.method"] = "GET";
    await save("schema.json", schema);
    const update = (values) =>
      updateWorkflowNode({ folder: path.basename(dir), nodeId: triggerId, values });
    const overrides = {
      "config.path": "/report",
      "config.method": "POST",
      "config.requestContentType": "text/plain",
    };
    await update(overrides);
    const saved = await readFile(path.join(dir, "schema.json"), "utf8");
    assert.deepEqual(JSON.parse(saved).nodeValues[triggerId], {
      ...schema.nodeValues[triggerId],
      ...overrides,
    });
    assert.deepEqual(
      JSON.parse(await readFile(path.join(dir, folder, "config.json"), "utf8")),
      config,
    );
    for (const [key, value, error] of [
      ["config.path", "missing-slash", /invalid endpoint/],
      ["config.method", "INVALID", /method/],
      ["config.requestContentType", "unknown/type", /requestContentType/],
      ["config.method", 42, /method/],
      ["config.requestContentType", null, /missing config value/],
    ]) {
      await assert.rejects(update({ [key]: value }), error);
      assert.equal(await readFile(path.join(dir, "schema.json"), "utf8"), saved);
    }
    config.config.properties.method.enum = ["GET"];
    await save(`${folder}/config.json`, config);
    assert.match((await validate()).errors[0].message, /method/);
    delete config.config.properties.method.enum;
    delete config.config.properties.requestContentType.enum;
    await save(`${folder}/config.json`, config);
    assert.deepEqual((await validate()).errors, []);
    await assert.rejects(update({ "config.method": "INVALID" }), /method/);
    await assert.rejects(
      update({ "config.requestContentType": "unknown/type" }),
      /requestContentType/,
    );
  });

  it("still checks defaults on inline REST triggers", async () => {
    const { dir, triggerId } = await sampleTriggers();
    await assert.rejects(
      updateWorkflowNode({
        folder: path.basename(dir),
        nodeId: triggerId,
        values: { "config.method": "GET" },
      }),
      /inconsistent .*method.* defaults/,
    );
  });

  it("accepts complete non-HTTP BuildShip triggers", async () => {
    const workflow = await createWorkflow({ name: "scheduled workflow", nodes: [] });
    const workflowDir = path.join(tempRepo, "workflows", workflow.folder);
    const triggersPath = path.join(workflowDir, "triggers.json");
    const triggers = JSON.parse(await readFile(triggersPath, "utf8"));
    const trigger = triggers[0];
    trigger._libRef = { libNodeRefId: "@buildship/cron", version: "1.0.0" };
    trigger.config = { properties: {}, type: "object" };
    trigger.data = { properties: {}, type: "object" };
    trigger.meta = { id: "cron", name: "Cron" };
    delete trigger.response;
    trigger.type = "cron";
    await writeFile(triggersPath, `${JSON.stringify([trigger], null, 2)}\n`, "utf8");
    const schemaPath = path.join(workflowDir, "schema.json");
    const schema = JSON.parse(await readFile(schemaPath, "utf8"));
    schema.nodeValues[trigger.id] = {};
    await writeFile(schemaPath, `${JSON.stringify(schema, null, 2)}\n`, "utf8");

    const result = await validateDeployment({ workflow: { folder: workflow.folder } });
    assert.equal(result.valid, true, JSON.stringify(result.errors, null, 2));
  });

  it("ignores UUIDs in expression string literals and comments", async () => {
    const workflow = await createWorkflow({ name: "literal UUID expression", nodes: [] });
    const schemaPath = path.join(tempRepo, "workflows", workflow.folder, "schema.json");
    const schema = JSON.parse(await readFile(schemaPath, "utf8"));
    const outputId = Object.keys(schema.nodeValues).find(
      (id) => "_$bsStatusCode_" in schema.nodeValues[id],
    );
    schema.nodeValues[outputId].literalUuid = {
      _$expression_:
        '(() => { /* 33333333-3333-4333-8333-333333333333 */ return "33333333-3333-4333-8333-333333333333"; })()',
    };
    await writeFile(schemaPath, `${JSON.stringify(schema, null, 2)}\n`, "utf8");

    const result = await validateDeployment({ workflow: { folder: workflow.folder } });
    assert.equal(result.valid, true, JSON.stringify(result.errors, null, 2));
  });

  it("still rejects syntax-level ctx.root references to unknown nodes", async () => {
    const workflow = await createWorkflow({ name: "unknown expression reference", nodes: [] });
    const schemaPath = path.join(tempRepo, "workflows", workflow.folder, "schema.json");
    const schema = JSON.parse(await readFile(schemaPath, "utf8"));
    const outputId = Object.keys(schema.nodeValues).find(
      (id) => "_$bsStatusCode_" in schema.nodeValues[id],
    );
    schema.nodeValues[outputId].unknownReference = {
      _$expression_: 'ctx?.["root"]?.["33333333-3333-4333-8333-333333333333"]?.value',
    };
    await writeFile(schemaPath, `${JSON.stringify(schema, null, 2)}\n`, "utf8");

    const result = await validateDeployment({ workflow: { folder: workflow.folder } });
    assert.equal(result.valid, false);
    assert.match(result.errors.map((error) => error.message).join("\n"), /unknown node id/);
  });

  it("reports unknown node references as deployment errors", async () => {
    const schemaPath = path.join(tempRepo, "workflows", workflowFolder, "schema.json");
    const schema = JSON.parse(await readFile(schemaPath, "utf8"));
    const nodeId = Object.keys(schema.nodeValues).find(
      (id) =>
        !("config.method" in schema.nodeValues[id]) &&
        !("_$bsStatusCode_" in schema.nodeValues[id]),
    );
    schema.nodeValues[nodeId].bad = {
      _$keys_: ["33333333-3333-4333-8333-333333333333", "value"],
    };
    await writeFile(schemaPath, `${JSON.stringify(schema, null, 2)}\n`, "utf8");
    const result = await validateDeployment({ workflow: { folder: workflowFolder } });
    assert.equal(result.valid, false);
    assert.match(result.errors.map((error) => error.message).join("\n"), /unknown node id/);
  });
});
