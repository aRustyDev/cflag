export function scopeName(project: string, environment: string): string {
  if (!project || !environment || project.includes("/") || environment.includes("/")) {
    throw new Error("CFLAG_PROJECT and CFLAG_ENVIRONMENT must be nonempty and cannot contain '/'");
  }
  return [project, environment].join("/");
}

export function scopedCatalogName(project: string, environment: string): string {
  return "catalog/" + scopeName(project, environment);
}

export function scopedFactsName(project: string, environment: string, runId: string): string {
  return "facts/" + scopeName(project, environment) + "/" + runId;
}

export const catalogName = scopedCatalogName("cflag", "local");
export const factsName = scopedFactsName("cflag", "local", "topology-smoke");
