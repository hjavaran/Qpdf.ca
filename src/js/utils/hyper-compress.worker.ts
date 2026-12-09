import { compress, verifyPassword, HyperError } from 'hyper-compress-wasm';
import type { HyperCompressRequest, HyperCompressResponse } from '@/types';
import { searchTargetSize } from './compress-target.js';

const ENCRYPT_KEY = new TextEncoder().encode('/Encrypt');

function hasEncryptKey(bytes: Uint8Array): boolean {
  for (
    let i = bytes.indexOf(ENCRYPT_KEY[0]);
    i !== -1;
    i = bytes.indexOf(ENCRYPT_KEY[0], i + 1)
  ) {
    if (ENCRYPT_KEY.every((byte, j) => bytes[i + j] === byte)) return true;
  }
  return false;
}

async function opensWith(
  input: Uint8Array,
  password: string
): Promise<boolean> {
  return !hasEncryptKey(input) || verifyPassword(input, password);
}

self.onmessage = async (e: MessageEvent<HyperCompressRequest>) => {
  const request = e.data;
  const { id } = request;
  try {
    const input = new Uint8Array(request.bytes);
    if (request.type === 'verify') {
      const response: HyperCompressResponse = {
        id,
        type: 'verified',
        valid: await opensWith(input, request.password),
      };
      self.postMessage(response);
      return;
    }
    const { options, removeRestrictions } = request;
    let result = await searchTargetSize((o) => compress(input, o), options, {
      // The owner-password guard below returns the original anyway.
      keepFirstRun: (first) =>
        !removeRestrictions &&
        !options.password &&
        hasEncryptKey(input) &&
        !hasEncryptKey(first.data),
      onProgress: (progress) => {
        const message: HyperCompressResponse = {
          id,
          type: 'progress',
          progress,
        };
        self.postMessage(message);
      },
    });
    let restricted = false;
    let restrictionsRemoved = false;
    if (
      !options.password &&
      hasEncryptKey(input) &&
      !hasEncryptKey(result.data)
    ) {
      // Engine 1.2 decrypts owner-password-only PDFs (they open without a
      // password) and writes them out unencrypted, dropping their permission
      // restrictions. 1.0 kept the encryption. Without the owner password we
      // cannot put it back, so return the original rather than strip it,
      // unless the user chose to override content protection.
      if (removeRestrictions) {
        restrictionsRemoved = true;
      } else {
        restricted = true;
        result = {
          ...result,
          data: input,
          compressedSize: input.length,
          metTarget:
            options.targetSizeBytes != null && options.targetSizeBytes > 0
              ? input.length <= options.targetSizeBytes
              : null,
          warnings: [
            ...result.warnings,
            'the PDF has owner-password restrictions that compressing would remove, so the original was kept',
          ],
        };
      }
    }
    if (
      !result.signed &&
      result.compressedSize === result.originalSize &&
      !options.password &&
      !(await opensWith(input, ''))
    ) {
      throw new HyperError('decrypt_failed', 'wrong or missing password');
    }
    const response: HyperCompressResponse = {
      id,
      type: 'result',
      result,
      restricted,
      restrictionsRemoved,
    };
    self.postMessage(response, { transfer: [result.data.buffer] });
  } catch (err) {
    const response: HyperCompressResponse = {
      id,
      type: 'error',
      code: err instanceof HyperError ? err.code : 'engine_error',
      message: err instanceof Error ? err.message : String(err),
    };
    self.postMessage(response);
  }
};
