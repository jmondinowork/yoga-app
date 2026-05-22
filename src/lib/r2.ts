import {
  S3Client,
  GetObjectCommand,
  PutObjectCommand,
  DeleteObjectCommand,
  ListObjectsV2Command,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

const R2_ENDPOINT = process.env.R2_ENDPOINT!;
const R2_ACCESS_KEY_ID = process.env.R2_ACCESS_KEY_ID!;
const R2_SECRET_ACCESS_KEY = process.env.R2_SECRET_ACCESS_KEY!;
const R2_BUCKET = process.env.R2_BUCKET!;

const r2Client = new S3Client({
  region: "auto",
  endpoint: R2_ENDPOINT,
  credentials: {
    accessKeyId: R2_ACCESS_KEY_ID,
    secretAccessKey: R2_SECRET_ACCESS_KEY,
  },
  // Désactive les checksums automatiques (CRC32) qui bloquent les uploads présignés depuis le browser
  requestChecksumCalculation: "WHEN_REQUIRED",
  responseChecksumValidation: "WHEN_REQUIRED",
});

export async function getPresignedUploadUrl(
  key: string,
  contentType: string,
  expiresInSeconds: number = 3600
): Promise<string> {
  const command = new PutObjectCommand({
    Bucket: R2_BUCKET,
    Key: key,
    ContentType: contentType,
  });
  return getSignedUrl(r2Client, command, { expiresIn: expiresInSeconds });
}

/**
 * Génère une URL présignée temporaire pour accéder à un fichier sur R2.
 * Usage serveur uniquement (ex: ffmpeg pour les thumbnails).
 * Pour servir des vidéos au browser, utiliser getVideoUrl().
 */
export async function getPresignedUrl(
  key: string,
  expiresInSeconds: number = 3600
): Promise<string> {
  const command = new GetObjectCommand({
    Bucket: R2_BUCKET,
    Key: key,
  });
  return getSignedUrl(r2Client, command, { expiresIn: expiresInSeconds });
}

export function resolveThumbnail(key: string | null | undefined): string | null {
  if (!key) return null;
  if (key.startsWith("http")) return key;
  const base = process.env.R2_PUBLIC_BASE_URL;
  if (!base) return null;
  return `${base.replace(/\/$/, "")}/${key}`;
}

/**
 * Génère une URL sécurisée vers le Cloudflare Worker vidéo (CDN mondial).
 * Le token HMAC lie l'URL à l'utilisateur et expire après 4h.
 */
export async function getVideoUrl(key: string, userId: string): Promise<string> {
  const secret = process.env.VIDEO_SIGNING_SECRET!;
  const workerUrl = process.env.VIDEO_WORKER_URL!;

  // Presigned URL valable 4h — le Worker la proxifie depuis le PoP edge le plus proche
  const presignedUrl = await getPresignedUrl(key, 4 * 3600);

  const payload = JSON.stringify({
    url: presignedUrl,
    uid: userId,
    exp: Date.now() + 4 * 60 * 60 * 1000,
  });
  const payloadB64 = Buffer.from(payload).toString("base64");

  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );

  const sigBytes = await crypto.subtle.sign(
    "HMAC",
    cryptoKey,
    new TextEncoder().encode(payloadB64)
  );
  const sigB64 = Buffer.from(sigBytes).toString("base64");

  const token = `${payloadB64}.${sigB64}`;
  return `${workerUrl}/stream?token=${encodeURIComponent(token)}`;
}

/**
 * Upload un fichier vers R2.
 */
export async function uploadToR2(
  key: string,
  body: Buffer | Uint8Array,
  contentType: string
): Promise<void> {
  const command = new PutObjectCommand({
    Bucket: R2_BUCKET,
    Key: key,
    Body: body,
    ContentType: contentType,
  });
  await r2Client.send(command);
}

/**
 * Récupère le contenu d'un fichier depuis R2.
 */
export async function getObjectFromR2(
  key: string
): Promise<{ body: Uint8Array; contentType: string }> {
  const command = new GetObjectCommand({
    Bucket: R2_BUCKET,
    Key: key,
  });
  const response = await r2Client.send(command);
  const body = await response.Body?.transformToByteArray();
  return {
    body: body || new Uint8Array(),
    contentType: response.ContentType || "application/octet-stream",
  };
}

/**
 * Supprime un fichier de R2.
 */
export async function deleteFromR2(key: string): Promise<void> {
  const command = new DeleteObjectCommand({
    Bucket: R2_BUCKET,
    Key: key,
  });
  await r2Client.send(command);
}

/**
 * Supprime tous les fichiers sous un préfixe R2 (ex: "cours/mon-slug/").
 */
export async function deleteR2Folder(prefix: string): Promise<void> {
  const listCommand = new ListObjectsV2Command({
    Bucket: R2_BUCKET,
    Prefix: prefix,
  });
  const response = await r2Client.send(listCommand);

  if (response.Contents?.length) {
    await Promise.all(
      response.Contents
        .filter((obj) => obj.Key)
        .map((obj) => deleteFromR2(obj.Key!))
    );
  }
}
