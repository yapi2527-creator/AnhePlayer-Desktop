/**
 * 酷狗概念版请求签名、登录与设备注册加密。
 * 协议参考 KuGouMusicApi（MIT），仅实现本功能需要的 MD5 / AES-CBC / RSA。
 */
import CryptoJS from 'crypto-js';

const ANDROID_SALT = 'LnT6xpN3khm36zse0QzvmgTZ3waWdRSA';
const WEB_SALT = 'NVPh5oo715z5DIWAeQlhMDsWXXQV4hwt';
const RSA_MODULUS_HEX =
    'c40a2d0da76511f3bb1cc2bbd3afbd8bea83b4d6b05b6c13eb8920c53f1af7679b32ba0d0edb843240ef1b836efed3ee240734c14c1399fd6594d16af22f52525d14d72e0155c6dcc8638d4f7bb94f3a0b1f4c29f991972f2a160a25eb0a9e724336be7f69bbd319ffab1c6dd8470b021dc434f3faba89f4a2a01b33bdbdd08b';
const RSA_MODULUS = BigInt(`0x${RSA_MODULUS_HEX}`);
const RSA_EXPONENT = 65537n;
const RSA_BLOCK_BYTES = 128;
const KEY_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789';

function randomBytes(length: number): Uint8Array {
    const output = new Uint8Array(length);
    const cryptoApi = (globalThis as any).crypto;
    if (cryptoApi && typeof cryptoApi.getRandomValues === 'function') {
        cryptoApi.getRandomValues(output);
    } else {
        for (let i = 0; i < length; i++) output[i] = Math.floor(Math.random() * 256);
    }
    return output;
}

export function bytesToHex(bytes: Uint8Array): string {
    let out = '';
    for (const byte of bytes) out += byte.toString(16).padStart(2, '0');
    return out;
}

export function hexToBytes(hex: string): Uint8Array {
    if (hex.length % 2 !== 0) throw new Error('酷狗加密响应格式不正确');
    const output = new Uint8Array(hex.length / 2);
    for (let i = 0; i < output.length; i++) {
        const value = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
        if (!Number.isFinite(value)) throw new Error('酷狗加密响应格式不正确');
        output[i] = value;
    }
    return output;
}

export function bytesToBase64(bytes: Uint8Array): string {
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary);
}

export function base64ToBytes(value: string): Uint8Array {
    const binary = atob(value);
    const output = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) output[i] = binary.charCodeAt(i);
    return output;
}

export function utf8Bytes(value: string): Uint8Array {
    return new TextEncoder().encode(value);
}

export function utf8Text(bytes: Uint8Array): string {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

export function randomKey(length: number): string {
    const bytes = randomBytes(length);
    let out = '';
    for (let i = 0; i < length; i++) out += KEY_CHARS[bytes[i] % KEY_CHARS.length];
    return out;
}

export function md5(value: string): string {
    return CryptoJS.MD5(CryptoJS.enc.Utf8.parse(value)).toString(CryptoJS.enc.Hex).toLowerCase();
}

export function mid(guid: string): string {
    return BigInt(`0x${md5(guid)}`).toString(10);
}

export function signature(params: Record<string, string>, body = '', web = false): string {
    const salt = web ? WEB_SALT : ANDROID_SALT;
    const sorted = Object.keys(params)
        .sort()
        .map((key) => `${key}=${params[key]}`)
        .join('');
    return md5(`${salt}${sorted}${body}${salt}`);
}

export function parameterKey(time: string): string {
    return md5(`3116${ANDROID_SALT}11440${time}`);
}

export function streamKey(hash: string, midValue: string, userId: string): string {
    return md5(`${hash}185672dd44712f60bb1736df5a377e82${3116}${midValue}${userId}`);
}

function aesEncrypt(input: Uint8Array, key: string, iv: string): Uint8Array {
    const encrypted = CryptoJS.AES.encrypt(
        CryptoJS.lib.WordArray.create(input as any),
        CryptoJS.enc.Utf8.parse(key),
        {
            iv: CryptoJS.enc.Utf8.parse(iv),
            mode: CryptoJS.mode.CBC,
            padding: CryptoJS.pad.Pkcs7,
        },
    );
    return hexToBytes(encrypted.ciphertext.toString(CryptoJS.enc.Hex));
}

function aesDecrypt(input: Uint8Array, key: string, iv: string): Uint8Array {
    const ciphertext = CryptoJS.enc.Hex.parse(bytesToHex(input));
    const decrypted = CryptoJS.AES.decrypt(
        CryptoJS.lib.CipherParams.create({ ciphertext }),
        CryptoJS.enc.Utf8.parse(key),
        {
            iv: CryptoJS.enc.Utf8.parse(iv),
            mode: CryptoJS.mode.CBC,
            padding: CryptoJS.pad.Pkcs7,
        },
    );
    const hex = decrypted.toString(CryptoJS.enc.Hex);
    return hexToBytes(hex);
}

export function encryptHex(value: string, key: string, iv: string): string {
    return bytesToHex(aesEncrypt(utf8Bytes(value), key, iv));
}

export function encryptLogin(value: string, key: string): string {
    const digest = md5(key);
    return encryptHex(value, digest, digest.slice(-16));
}

export function decryptLogin(hex: string, key: string): string {
    const digest = md5(key);
    return utf8Text(aesDecrypt(hexToBytes(hex), digest, digest.slice(-16)));
}

export function encryptDevice(value: string, key: string): string {
    const digest = md5(key);
    return bytesToBase64(aesEncrypt(utf8Bytes(value), digest.slice(0, 16), digest.slice(-16)));
}

export function decryptDevice(bytes: Uint8Array, key: string): string {
    const digest = md5(key);
    return utf8Text(aesDecrypt(bytes, digest.slice(0, 16), digest.slice(-16)));
}

function modPow(base: bigint, exponent: bigint, modulus: bigint): bigint {
    let result = 1n;
    let value = base % modulus;
    let power = exponent;
    while (power > 0n) {
        if (power & 1n) result = (result * value) % modulus;
        value = (value * value) % modulus;
        power >>= 1n;
    }
    return result;
}

function rsaEncryptBlock(block: Uint8Array): string {
    let value = 0n;
    for (const byte of block) value = (value << 8n) | BigInt(byte);
    const encrypted = modPow(value, RSA_EXPONENT, RSA_MODULUS);
    return encrypted
        .toString(16)
        .padStart(RSA_BLOCK_BYTES * 2, '0')
        .toLowerCase();
}

export function rsa(value: string, raw = false): string {
    const data = utf8Bytes(value);
    if (data.length > RSA_BLOCK_BYTES - 11) {
        if (raw) throw new Error('酷狗登录参数过长');
    }
    if (raw) {
        if (data.length > RSA_BLOCK_BYTES) throw new Error('酷狗登录参数过长');
        const block = new Uint8Array(RSA_BLOCK_BYTES);
        block.set(data);
        return rsaEncryptBlock(block);
    }
    const paddingLength = RSA_BLOCK_BYTES - 3 - data.length;
    if (paddingLength < 8) throw new Error('酷狗登录参数过长');
    const block = new Uint8Array(RSA_BLOCK_BYTES);
    block[0] = 0x00;
    block[1] = 0x02;
    let offset = 2;
    while (offset < 2 + paddingLength) {
        const random = randomBytes(paddingLength);
        for (const byte of random) {
            if (offset >= 2 + paddingLength) break;
            if (byte !== 0) block[offset++] = byte;
        }
    }
    block[offset++] = 0x00;
    block.set(data, offset);
    return rsaEncryptBlock(block);
}
