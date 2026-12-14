import { AccountModel } from './account-model';

export type Severity = 'critical' | 'high' | 'medium' | 'low';

/** One problem on one resource. */
export interface DetectedProblem {
  arn: string;
  /** Evidence: what in the configuration makes this a problem. Stored with the finding. */
  details: Record<string, unknown>;
}

export interface DetectionResult {
  problems: DetectedProblem[];
  /**
   * Resources this detector could not judge because data it needs is missing
   * (e.g. an instance whose subnet we have never been able to read). Their
   * findings are left exactly as they are: neither opened nor resolved.
   */
  undetermined: string[];
}

/**
 * One kind of problem. A detector is a pure function of the account model:
 * it never reads names or tags, only configuration, the way AWS evaluates it.
 * Adding a kind of problem = one new file implementing this + one line in
 * detectors/index.ts.
 */
export interface Detector {
  kind: string;
  title: string;
  severity: Severity;
  /** Resource types its findings are attached to. */
  resourceTypes: string[];
  detect(model: AccountModel): DetectionResult;
}

export const nothing = (): DetectionResult => ({ problems: [], undetermined: [] });
