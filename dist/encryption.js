import tweetnacl from 'tweetnacl';
import tweetnaclUtil from 'tweetnacl-util';
import zlib from 'zlib';
import { promisify } from 'util';
const gzip = promisify(zlib.gzip);
const gunzip = promisify(zlib.gunzip);
const { encodeBase64, decodeBase64, encodeUTF8, decodeUTF8 } = tweetnaclUtil;
const COMPRESS_THRESHOLD = 512;
export async function encrypt(data, key) {
    const nonce = tweetnacl.randomBytes(24);
    const jsonStr = JSON.stringify(data);
    let message;
    let compressed = false;
    if (jsonStr.length > COMPRESS_THRESHOLD) {
        const compressedBuf = await gzip(Buffer.from(jsonStr, 'utf8'));
        message = new Uint8Array(compressedBuf);
        compressed = true;
    }
    else {
        message = decodeUTF8(jsonStr);
    }
    const encrypted = tweetnacl.secretbox(message, nonce, key);
    const result = {
        n: encodeBase64(nonce),
        c: encodeBase64(encrypted),
    };
    if (compressed)
        result.z = true;
    return result;
}
export async function decrypt(encrypted, key) {
    try {
        const nonce = decodeBase64(encrypted.n);
        const ciphertext = decodeBase64(encrypted.c);
        const decrypted = tweetnacl.secretbox.open(ciphertext, nonce, key);
        if (!decrypted)
            return null;
        if (encrypted.z) {
            const decompressed = await gunzip(Buffer.from(decrypted));
            return JSON.parse(decompressed.toString('utf8'));
        }
        else {
            return JSON.parse(encodeUTF8(decrypted));
        }
    }
    catch {
        return null;
    }
}
export function isEncrypted(msg) {
    return msg !== null && typeof msg === 'object' && typeof msg.n === 'string' && typeof msg.c === 'string';
}
export function decodeKey(encodedKey) {
    return decodeBase64(encodedKey);
}
export async function parseMessage(data, sessionKey) {
    try {
        const parsed = JSON.parse(data);
        if (sessionKey && isEncrypted(parsed)) {
            return await decrypt(parsed, sessionKey);
        }
        return parsed;
    }
    catch {
        return null;
    }
}
export async function encryptAndSend(ws, msg, sessionKey) {
    try {
        if (sessionKey) {
            const encrypted = await encrypt(msg, sessionKey);
            ws.send(JSON.stringify(encrypted));
        }
        else {
            ws.send(JSON.stringify(msg));
        }
    }
    catch (err) {
        console.error('[encryptAndSend] Failed to send message:', err.message);
    }
}
/**
 * E2E-encrypt data with the shared e2eKey.
 * Wraps the existing encrypt() output with an `e2e: true` flag.
 */
export async function e2eEncrypt(data, e2eKey) {
    const envelope = await encrypt(data, e2eKey);
    return { e2e: true, ...envelope };
}
/**
 * E2E-decrypt an E2E envelope. Returns null on failure.
 */
export async function e2eDecrypt(msg, e2eKey) {
    return decrypt(msg, e2eKey);
}
/**
 * Check if a message is an E2E-encrypted envelope (has e2e: true + n + c).
 */
export function isE2EEncrypted(msg) {
    return isEncrypted(msg) && msg.e2e === true;
}
//# sourceMappingURL=encryption.js.map