import { arr, obj, str } from '../../resource-types/resource-type';
import { Detector, DetectedProblem } from '../detector';

/**
 * EBS volume attached to nothing: no attachment in state attached/attaching
 * (AWS reports such a volume as State "available"). Costs money, and often
 * holds data nobody is looking after.
 */
export const unattachedEbsVolume: Detector = {
  kind: 'ebs-volume-unattached',
  title: 'EBS volume is not attached to any instance',
  severity: 'low',
  resourceTypes: ['ec2:volume'],
  detect(model) {
    const problems: DetectedProblem[] = [];
    for (const v of model.ofType('ec2:volume')) {
      const live = arr(v.attributes.Attachments).filter((x) => ['attached', 'attaching'].includes(String(obj(x).State ?? 'attached')));
      if (live.length > 0 || v.attributes.State === 'in-use') continue;
      problems.push({
        arn: v.arn,
        details: { volumeId: v.id, state: v.attributes.State ?? null, sizeGiB: v.attributes.Size ?? null, encrypted: v.attributes.Encrypted ?? null },
      });
    }
    return { problems, undetermined: [] };
  },
};

/** Elastic IP associated with nothing: no instance, no network interface, no association. Billed while idle. */
export const unattachedElasticIp: Detector = {
  kind: 'elastic-ip-unattached',
  title: 'Elastic IP is not associated with anything',
  severity: 'low',
  resourceTypes: ['ec2:address'],
  detect(model) {
    const problems: DetectedProblem[] = [];
    for (const ip of model.ofType('ec2:address')) {
      const a = ip.attributes;
      if (str(a.AssociationId) || str(a.InstanceId) || str(a.NetworkInterfaceId)) continue;
      problems.push({ arn: ip.arn, details: { allocationId: ip.id, publicIp: a.PublicIp ?? null } });
    }
    return { problems, undetermined: [] };
  },
};
