import { assert, assertEquals } from "jsr:@std/assert@1.0.13";
import { parse } from "jsr:@std/yaml@1.0.5";

type Document = Record<string, any>;

const root = new URL("../", import.meta.url);

function readText(path: string): string {
  return Deno.readTextFileSync(new URL(path, root));
}

function readYaml(path: string): Document {
  return parse(readText(path)) as Document;
}

const workflowPaths = [
  ".github/workflows/cd.yaml",
  ".github/workflows/ci.yaml",
  ".github/workflows/search-monitor.yaml",
];

function steps(workflow: Document): Document[] {
  return Object.values(workflow.jobs as Record<string, Document>).flatMap(
    (job) => job.steps ?? [],
  );
}

Deno.test("cd deploys only after the CI jobs pass on the same commit", () => {
  const cd = readYaml(".github/workflows/cd.yaml");

  assertEquals(cd.on.push.branches, ["main"]);
  assertEquals(cd.jobs.tests.uses, "./.github/workflows/ci.yaml");
  assert(cd.jobs.cd.needs.includes("tests"));
  assert(cd.jobs.cd.needs.includes("ci"));

  const ci = readYaml(".github/workflows/ci.yaml");
  assert("workflow_call" in ci.on);
  assert(!("push" in ci.on));
});

Deno.test("cd serialises deploys and waits for the rollouts", () => {
  const cd = readYaml(".github/workflows/cd.yaml");

  assertEquals(cd.jobs.cd.concurrency.group, "deploy");
  assertEquals(cd.jobs.cd.concurrency["cancel-in-progress"], false);

  const rollouts = steps(cd).filter((step) =>
    String(step.run ?? "").includes("rollout status")
  );
  assertEquals(rollouts.length, 1);
  assert(String(rollouts[0].run).includes("deployment/web"));
  assert(String(rollouts[0].run).includes("deployment/mcp"));
  assert(String(rollouts[0].run).includes("--timeout"));
});

Deno.test("only the deploy job can write, and cloud credentials stay off workflow scope", () => {
  const cd = readYaml(".github/workflows/cd.yaml");

  assertEquals(cd.permissions, { contents: "read" });
  assertEquals(cd.jobs.ci.permissions, { contents: "read" });
  assertEquals(cd.jobs.cd.permissions, { contents: "write" });
  assertEquals(cd.env, undefined);
  assertEquals(cd.jobs.ci.env, undefined);
  assertEquals(cd.jobs.cd.env, undefined);

  const credentialed = steps(cd).filter((step) =>
    "OCI_CLI_KEY_CONTENT" in (step.env ?? {})
  );
  const credentialedUses = credentialed.map((step) =>
    String(step.uses).split("@")[0]
  );
  assertEquals(credentialedUses, [
    "oracle-actions/get-ocir-repository",
    "oracle-actions/login-ocir",
    "oracle-actions/configure-kubectl-oke",
  ]);
});

Deno.test("every third-party action is pinned to a full commit SHA", () => {
  const unpinned = workflowPaths.flatMap((path) =>
    steps(readYaml(path))
      .map((step) => String(step.uses ?? ""))
      .filter((uses) => uses !== "" && !uses.startsWith("./"))
      .filter((uses) => !/@[0-9a-f]{40}$/.test(uses))
  );

  assertEquals(unpinned, []);
});
