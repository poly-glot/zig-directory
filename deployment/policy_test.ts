import { assert, assertEquals } from "jsr:@std/assert@1.0.13";
import { parse, parseAll } from "jsr:@std/yaml@1.0.5";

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

function stepIndex(job: Document, fragment: string): number {
  const index = (job.steps as Document[]).findIndex((step) =>
    String(step.run ?? "").includes(fragment)
  );
  assert(index !== -1, fragment);
  return index;
}

Deno.test("cd serialises deploys and refuses to deploy an older commit over a newer one", () => {
  const cd = readYaml(".github/workflows/cd.yaml");

  assertEquals(cd.jobs.cd.concurrency.group, "deploy");
  assertEquals(cd.jobs.cd.concurrency["cancel-in-progress"], false);

  const order = stepIndex(cd.jobs.cd, "merge-base --is-ancestor");
  const orderRun = String(cd.jobs.cd.steps[order].run);
  assert(orderRun.includes("--ignore-not-found"));
  assert(!orderRun.includes("|| true"));
  const apply = stepIndex(cd.jobs.cd, "kubectl apply -k");
  assert(order < apply);

  const unguarded = (cd.jobs.cd.steps as Document[]).slice(order + 1).filter((
    step,
  ) => step.if !== "steps.order.outputs.superseded != 'true'");
  assertEquals(unguarded, []);
});

Deno.test("cd waits for web and mcp, then dmozdb, then smoke-tests, and only then records the tags", () => {
  const job = readYaml(".github/workflows/cd.yaml").jobs.cd;

  const apply = stepIndex(job, "kubectl apply -k");
  const frontends = stepIndex(job, 'rolled_out web "$WEB_REVISION"');
  const backend = stepIndex(job, "rollout status statefulset/dmozdb");
  const smoke = stepIndex(job, "web/scripts/search-probe.ts");
  const record = stepIndex(job, "git push origin HEAD:main");
  assertEquals(
    [apply, frontends, backend, smoke, record],
    [apply, frontends, backend, smoke, record].toSorted((a, b) => a - b),
  );

  const frontendsRun = String(job.steps[frontends].run);
  assert(frontendsRun.includes('rolled_out mcp "$MCP_REVISION"'));
  assert(frontendsRun.includes("--timeout=5m"));
  assert(frontendsRun.includes('rollout undo "deployment/$NAME"'));
  assert(String(job.steps[backend].run).includes("--timeout=40m"));
  assert(String(job.steps[smoke].run).includes("/healthz/backend"));
  assert(String(job.steps[apply].run).includes("backend_changed=true"));
  assertEquals(
    job.steps[smoke].env.BACKEND_CHANGED,
    "${{ steps.apply.outputs.backend_changed }}",
  );
  assert(String(job.steps[smoke].run).includes("ATTEMPTS=20"));

  const commits = (job.steps as Document[]).filter((step) =>
    String(step.run ?? "").includes("git commit")
  );
  assertEquals(commits.length, 1);
  assert(String(commits[0].run).includes("[skip ci]"));
});

Deno.test("the StatefulSets are never undone by a workflow", () => {
  const undone = workflowPaths.flatMap((path) =>
    steps(readYaml(path))
      .map((step) => String(step.run ?? ""))
      .filter((run) => /rollout undo[^\n]*statefulset/.test(run))
  );

  assertEquals(undone, []);
});

Deno.test("web probes its own process, drains before it stops and keeps one pod through a disruption", () => {
  const documents = parseAll(
    readText("deployment/base/web.yaml"),
  ) as Document[];
  const deployment = documents.find((d) => d.kind === "Deployment")!;
  const budget = documents.find((d) => d.kind === "PodDisruptionBudget")!;
  const pod = deployment.spec.template.spec;
  const web = pod.containers[0];

  for (const probe of [web.startupProbe, web.readinessProbe]) {
    assertEquals(probe.httpGet.path, "/healthz");
    assertEquals(probe.timeoutSeconds, 3);
  }
  assertEquals(web.lifecycle.preStop.exec.command, ["sleep", "10"]);
  assertEquals(pod.terminationGracePeriodSeconds, 40);
  assertEquals(deployment.spec.strategy.rollingUpdate, {
    maxSurge: 1,
    maxUnavailable: 0,
  });
  assertEquals(budget.spec.minAvailable, 1);
  assertEquals(budget.spec.selector.matchLabels, { app: "web" });
});

Deno.test("denokv runs a digest, never a moving tag", () => {
  const documents = parseAll(
    readText("deployment/base/denokv.yaml"),
  ) as Document[];
  const statefulSet = documents.find((d) => d.kind === "StatefulSet")!;

  assert(
    /@sha256:[0-9a-f]{64}$/.test(
      statefulSet.spec.template.spec.containers[0].image,
    ),
  );
});

Deno.test("the search monitor reports to an issue without putting probe output on a command line", () => {
  const monitor = readYaml(".github/workflows/search-monitor.yaml");
  const job = monitor.jobs.probe;

  assertEquals(job.permissions, { contents: "read", issues: "write" });

  const runs = (job.steps as Document[]).map((step) => String(step.run ?? ""));
  assert(runs.some((run) => run.includes("gh issue create")));
  assert(runs.some((run) => run.includes("gh issue comment")));
  assert(runs.some((run) => run.includes("gh issue close")));
  assertEquals(runs.filter((run) => /\$\(\s*cat /.test(run)), []);
  assertEquals(runs.filter((run) => run.includes("${{")), []);
});

Deno.test("only the deploy job can write, and cloud credentials stay off workflow scope", () => {
  const cd = readYaml(".github/workflows/cd.yaml");

  assertEquals(cd.permissions, { contents: "read" });
  assertEquals(cd.jobs.ci.permissions, { contents: "read" });
  assertEquals(cd.jobs.cd.permissions, { contents: "write" });
  assertEquals(cd.env, undefined);
  assertEquals(cd.jobs.ci.env, undefined);

  const credentialKey = "OCI_CLI_KEY_CONTENT";
  assert(credentialKey in cd.jobs.cd.env);

  const credentialedCi = cd.jobs.ci.steps.filter((step: Document) =>
    credentialKey in (step.env ?? {})
  );
  assertEquals(
    credentialedCi.map((step: Document) => String(step.uses).split("@")[0]),
    ["oracle-actions/get-ocir-repository", "oracle-actions/login-ocir"],
  );
});

Deno.test("every kubectl step runs with the OCI credentials its kubeconfig shells out for", () => {
  const cd = readYaml(".github/workflows/cd.yaml");

  for (
    const [name, job] of Object.entries(cd.jobs as Record<string, Document>)
  ) {
    for (const step of job.steps ?? []) {
      if (!String(step.run ?? "").includes("kubectl")) continue;
      const credentialed = "OCI_CLI_KEY_CONTENT" in (step.env ?? {}) ||
        "OCI_CLI_KEY_CONTENT" in (job.env ?? {});
      assert(credentialed, `${name}: ${step.name}`);
    }
  }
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

Deno.test("the backend image builds from digest-pinned bases and a checksummed Zig toolchain", () => {
  const dockerfile = readText("Dockerfile.backend");
  const bases = dockerfile.split("\n").filter((line) =>
    line.startsWith("FROM ")
  );

  assertEquals(bases.length, 2);
  for (const base of bases) {
    assert(/^FROM \S+@sha256:[0-9a-f]{64}( AS \S+)?$/.test(base), base);
  }
  assert(dockerfile.includes("sha256sum -c"));
  assert(!/curl [^\n]*\\?\n?\s*\|\s*tar/.test(dockerfile));
  for (const arch of ["AARCH64", "X86_64"]) {
    assert(
      new RegExp(`^ARG ZIG_SHA256_${arch}=[0-9a-f]{64}$`, "m").test(dockerfile),
      arch,
    );
  }
});
