import { describe, it, expect } from 'vitest';
import { allInOrder } from '../../src/tools/_parallel.js';

describe('allInOrder', () => {
  it('throws the first failure in argument order, not in time order', async () => {
    const slowFirst = new Promise((_, reject) => setTimeout(() => reject(new Error('first')), 20));
    const fastSecond = Promise.reject(new Error('second'));
    await expect(allInOrder([slowFirst, fastSecond])).rejects.toThrow('first');
  });
});
