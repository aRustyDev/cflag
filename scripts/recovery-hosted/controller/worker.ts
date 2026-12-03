// The dev server is bound to loopback; the remote Worker has no public route.
export default {
  fetch(request: Request, env: { RECOVERY: Fetcher; REHEARSAL_WORKER: string }) {
    if (new URL(request.url).pathname === "/__rehearsal_identity") return Response.json({ worker: env.REHEARSAL_WORKER });
    return env.RECOVERY.fetch(request);
  },
};
