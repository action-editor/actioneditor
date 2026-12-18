/**
 * S3's public surface. Public buckets need no credential, so reading them is the reader itself
 * (./reader.ts). Buckets that are not public are read with the person's own access keys or a role
 * this install assumes (./connect.ts).
 */
export { s3Connect, s3ExternalId } from "./connect";
export { parseS3ShareLink, s3ShareReader, s3Storage } from "./reader";
export { s3Definition } from "./definition";
export { s3Writer } from "./writer";
export { accountS3Config, readAccountS3File, s3AccountStore } from "./account-store";
export { type S3CompatibleService, s3MyFiles } from "./account-my-files";
