import { describe, expect, it } from 'vitest';

import { founderReason } from './model-answers';

describe('whether code may act on what the model answered (plan P23)', () => {
  it('needs a founder when the model asks for one, and when it is not sure', () => {
    expect(founderReason({ needs_human: false, confidence: 'high' })).toBeNull();
    expect(founderReason({ needs_human: false, confidence: 'medium' })).toBeNull();
    expect(founderReason({ needs_human: false, confidence: 'low' })).toBe('low_confidence');
    expect(founderReason({ needs_human: true, confidence: 'high' })).toBe('needs_human');
    expect(founderReason({ needs_human: true, confidence: 'low' })).toBe('needs_human');
  });
});
