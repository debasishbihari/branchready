export interface Check {
  id: string;
  label: string;
  status: 'ready' | 'stale' | 'missing' | 'unverified';
  detail: string;
  fix?: string[];
}

export interface ProjectStatus {
  ready: boolean;
  checks: Check[];
}

export function inspectProject(
  directory?: string,
  options?: { env?: Record<string, string | undefined> },
): Promise<ProjectStatus>;

export function markReady(directory: string, id: string): Promise<Check>;
