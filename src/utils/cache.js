class MemoryCache {
  constructor(maxSize = 2000, pruneIntervalMs = 60000) {
    this.cache = new Map();
    this.maxSize = maxSize;

    // Periodically prune fully expired items beyond stale grace window
    if (pruneIntervalMs > 0) {
      this.pruneInterval = setInterval(() => this.prune(), pruneIntervalMs);
      if (this.pruneInterval && typeof this.pruneInterval.unref === 'function') {
        this.pruneInterval.unref();
      }
    }
  }

  /**
   * Store a value in the cache with a specified TTL and Stale-While-Revalidate grace period.
   * @param {string} key 
   * @param {any} value 
   * @param {number} ttlSeconds - Time until fresh expires (default 60s)
   * @param {number} staleGraceSeconds - Additional time stale data is served instantly (default 3600s)
   */
  set(key, value, ttlSeconds = 60, staleGraceSeconds = 3600) {
    this.cache.delete(key);

    // Evict oldest if full
    if (this.cache.size >= this.maxSize) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey) {
        this.cache.delete(oldestKey);
      }
    }

    const now = Date.now();
    const expiresAt = now + (ttlSeconds * 1000);
    const staleUntil = expiresAt + (staleGraceSeconds * 1000);
    this.cache.set(key, { value, expiresAt, staleUntil });
  }

  /**
   * Retrieve a value from the cache.
   * Returns { value, isStale } if found within valid or stale grace window, or null if expired/missing.
   * Moves accessed keys to end of Map (LRU).
   * @param {string} key 
   * @returns {{ value: any, isStale: boolean } | null}
   */
  get(key) {
    const cached = this.cache.get(key);
    if (!cached) return null;
    
    const now = Date.now();
    if (now > cached.staleUntil) {
      this.cache.delete(key);
      return null;
    }

    // Refresh insertion order (LRU)
    this.cache.delete(key);
    this.cache.set(key, cached);

    const isStale = now > cached.expiresAt;
    return { value: cached.value, isStale };
  }

  /**
   * Delete a specific key from the cache.
   * @param {string} key 
   */
  del(key) {
    this.cache.delete(key);
  }

  /**
   * Flush the entire cache.
   */
  flush() {
    this.cache.clear();
  }

  /**
   * Mark all keys matching a specific substring/pattern as stale.
   * Unlike delPattern, this keeps the existing data in memory so the next GET
   * request returns instantly in < 1ms as STALE instead of waiting for a slow cold query.
   * @param {string} pattern 
   */
  markStalePattern(pattern) {
    for (const [key, cached] of this.cache.entries()) {
      if (key.includes(pattern)) {
        cached.expiresAt = 0; // Mark stale, keep in memory until staleUntil
      }
    }
  }

  /**
   * Delete all keys matching a specific substring/pattern.
   * @param {string} pattern 
   */
  delPattern(pattern) {
    for (const key of this.cache.keys()) {
      if (key.includes(pattern)) {
        this.cache.delete(key);
      }
    }
  }

  /**
   * Remove all entries past their stale grace period from memory.
   */
  prune() {
    const now = Date.now();
    for (const [key, cached] of this.cache.entries()) {
      if (now > cached.staleUntil) {
        this.cache.delete(key);
      }
    }
  }
}

export const cache = new MemoryCache();
