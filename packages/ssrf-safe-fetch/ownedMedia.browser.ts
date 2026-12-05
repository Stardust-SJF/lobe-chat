import type * as server from './ownedMedia';

// Browsers use the public URL and the existing fetch path.
export const readSignedMedia: typeof server.readSignedMedia = () => undefined;
export const readOwnedAttachment: typeof server.readOwnedAttachment = () => undefined;
export const resolveModelFile: typeof server.resolveModelFile = async (value) => value;
