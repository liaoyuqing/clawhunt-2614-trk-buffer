import type { KeyValueStorage } from "./types.js";

export class MemoryStorage implements KeyValueStorage {
  private readonly data = new Map<string, string>();

  getItem(key: string): string | null {
    const value = this.data.get(key);
    return value === undefined ? null : value;
  }

  setItem(key: string, value: string): void {
    this.data.set(key, value);
  }

  removeItem(key: string): void {
    this.data.delete(key);
  }
}

export interface WxStorageApi {
  getStorageSync(key: string): unknown;
  setStorageSync(key: string, value: unknown): void;
  removeStorageSync(key: string): void;
}

export class WxStorage implements KeyValueStorage {
  constructor(private readonly wx: WxStorageApi) {}

  getItem(key: string): string | null {
    const value = this.wx.getStorageSync(key);
    if (typeof value === "string") {
      return value === "" ? null : value;
    }
    if (value === null || value === undefined) {
      return null;
    }
    if (typeof value === "object") {
      return JSON.stringify(value);
    }
    return String(value);
  }

  setItem(key: string, value: string): void {
    this.wx.setStorageSync(key, value);
  }

  removeItem(key: string): void {
    this.wx.removeStorageSync(key);
  }
}
