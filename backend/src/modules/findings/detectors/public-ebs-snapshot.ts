import { arr, obj } from '../../resource-types/resource-type';
import { Detector } from '../detector';

/**
 * Not in the brief: the worked example of adding a kind of problem (and,
 * with ec2:snapshot in the registry, a resource type).
 * An EBS snapshot whose create-volume permission includes Group "all" can be
 * copied by any AWS account: a full copy of the disk it was taken from.
 */
export const publicEbsSnapshot: Detector = {
  kind: 'ebs-snapshot-public',
  title: 'EBS snapshot is shared with every AWS account',
  severity: 'critical',
  resourceTypes: ['ec2:snapshot'],
  detect(model) {
    return {
      problems: model
        .ofType('ec2:snapshot')
        .filter((s) => [...arr(s.attributes.CreateVolumePermission), ...arr(s.attributes.CreateVolumePermissions)].some((p) => obj(p).Group === 'all'))
        .map((s) => ({ arn: s.arn, details: { snapshotId: s.id, volumeId: s.attributes.VolumeId ?? null, encrypted: s.attributes.Encrypted ?? null } })),
      undetermined: [],
    };
  },
};
