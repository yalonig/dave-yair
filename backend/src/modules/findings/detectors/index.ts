import { Detector } from '../detector';
import { adminIamRole } from './admin-iam-role';
import { instanceInPublicSubnet } from './instance-in-public-subnet';
import { publicEbsSnapshot } from './public-ebs-snapshot';
import { publicS3Bucket } from './public-s3-bucket';
import { unattachedEbsVolume, unattachedElasticIp } from './unattached-resources';

/** Every kind of problem the system raises. Adding one = one file + one line here. */
export const DETECTORS: Detector[] = [
  publicS3Bucket,
  adminIamRole,
  instanceInPublicSubnet,
  unattachedEbsVolume,
  unattachedElasticIp,
  publicEbsSnapshot,
];
