const DRAIN_DEADLINE_MS = 25_000;
const DRAINED_EXIT_CODE = 0;
const DEADLINE_EXIT_CODE = 1;

const { default: fetcher } = await import("./_fresh/server.js");

const server = Deno.serve(
  {
    hostname: Deno.env.get("HOSTNAME"),
    port: Number(Deno.env.get("PORT") ?? 8000),
  },
  fetcher.fetch,
);

function drainAndExit(): void {
  Deno.removeSignalListener("SIGTERM", drainAndExit);
  console.log(JSON.stringify({ shutdown: "draining" }));

  setTimeout(() => {
    console.error(
      JSON.stringify({ shutdown: "deadline", ms: DRAIN_DEADLINE_MS }),
    );
    Deno.exit(DEADLINE_EXIT_CODE);
  }, DRAIN_DEADLINE_MS);

  server.shutdown().then(() => {
    console.log(JSON.stringify({ shutdown: "drained" }));
    Deno.exit(DRAINED_EXIT_CODE);
  });
}

Deno.addSignalListener("SIGTERM", drainAndExit);
