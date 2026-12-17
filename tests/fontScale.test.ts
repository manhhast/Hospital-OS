import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DEFAULT_FONT_SCALE,
  FONT_SCALE_PRESETS,
  getFontScalePreset,
  normalizeFontScale,
} from '../src/utils/fontScale';
import { validatePreferenceValue } from '../server/postgresSync';

describe('Font Scale Customization (fontScale.ts & postgresSync validation)', () => {
  it('normalizes valid font scale presets and falls back safely for invalid input', () => {
    assert.equal(normalizeFontScale('small'), 'small');
    assert.equal(normalizeFontScale('LARGE'), 'large');
    assert.equal(normalizeFontScale(' xlarge '), 'xlarge');
    assert.equal(normalizeFontScale('unknown'), DEFAULT_FONT_SCALE);
    assert.equal(normalizeFontScale(null), DEFAULT_FONT_SCALE);
    assert.equal(normalizeFontScale(123), DEFAULT_FONT_SCALE);
  });

  it('provides distinct presets and returns metadata for each mode', () => {
    assert.equal(FONT_SCALE_PRESETS.length, 4);
    assert.equal(getFontScalePreset('normal').percentLabel, '100%');
    assert.equal(getFontScalePreset('large').rootClass, 'font-scale-large');
    assert.equal(getFontScalePreset('xlarge').percentLabel, '125%');
  });

  it('validates font_scale preference cleanly on the server', () => {
    for (const mode of ['small', 'normal', 'large', 'xlarge']) {
      const ok = validatePreferenceValue('font_scale', mode);
      assert.equal(ok.valid, true);
      if (ok.valid) {
        assert.equal(ok.value, mode);
      }
    }
    const invalid1 = validatePreferenceValue('font_scale', 'huge');
    assert.equal(invalid1.valid, false);
    const invalid2 = validatePreferenceValue('font_scale', 16);
    assert.equal(invalid2.valid, false);
  });
});
