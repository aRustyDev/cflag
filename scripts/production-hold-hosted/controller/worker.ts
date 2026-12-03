export default {
  fetch(request: Request, env: { HOLD_TEST: Fetcher; REHEARSAL_WORKER: string }) {
    if (new URL(request.url).pathname === "/__rehearsal_identity") return Response.json({ worker: env.REHEARSAL_WORKER });
    return env.HOLD_TEST.fetch(request);
  },
};
