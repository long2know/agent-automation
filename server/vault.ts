import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { credentialsSchema } from "../shared/index.js";
import type { Vault } from "./core.js";
import { AppError } from "./errors.js";

const fingerprint = (key: Buffer) => createHash("sha256").update(key).digest("hex").slice(0, 24);

export function createVault(keys: Buffer[]): Vault {
  if (!keys.length || keys.some((key) => key.length !== 32)) throw new Error("Missing or invalid vault keys");
  const keyring = new Map(keys.map((key) => [fingerprint(key), key]));
  return {
    seal(context, value) {
      const nonce = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", keys[0], nonce);
      cipher.setAAD(Buffer.from(context));
      const encrypted = Buffer.concat([
        cipher.update(JSON.stringify(credentialsSchema.parse(value))),
        cipher.final(),
      ]);
      return [
        fingerprint(keys[0]),
        nonce.toString("base64"),
        encrypted.toString("base64"),
        cipher.getAuthTag().toString("base64"),
      ].join(":");
    },
    open(context, ciphertext) {
      const [kid, iv, payload, tag] = ciphertext.split(":");
      const key = keyring.get(kid);
      if (!key) throw new AppError(500, "key_missing", "Credential key unavailable; check key rotation");
      const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64"), { authTagLength: 16 });
      decipher.setAAD(Buffer.from(context));
      decipher.setAuthTag(Buffer.from(tag, "base64"));
      const plaintext = Buffer.concat([decipher.update(Buffer.from(payload, "base64")), decipher.final()]);
      return credentialsSchema.parse(JSON.parse(plaintext.toString("utf8")));
    },
  };
}
