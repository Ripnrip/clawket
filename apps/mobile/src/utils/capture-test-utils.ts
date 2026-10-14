import { CaptureStorageLike } from '../services/capture-store';

/**
 * In-memory AsyncStorage stand-in for capture queue tests.
 */
export function makeMemoryStorage(): CaptureStorageLike & { dump(): string | null } {
  let value: string | null = null;
  return {
    async getItem() {
      return value;
    },
    async setItem(_key: string, next: string) {
      value = next;
    },
    dump() {
      return value;
    },
  };
}
