export default { fetch(request: Request, env: { RECOVERY: Fetcher }) { return env.RECOVERY.fetch(request); } } satisfies ExportedHandler<{ RECOVERY: Fetcher }>;
