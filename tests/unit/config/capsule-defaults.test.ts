import { describe, expect, it } from 'vitest';

import { createDefaultSettings, normalizeSettings } from '@/core/config';

describe('Capsule persist mode defaults and normalization (#3)', () => {
    it('defaults capsulePersistMode to auto_hide in createDefaultSettings', () => {
        const settings = createDefaultSettings();
        expect(settings.capsulePersistMode).toBe('auto_hide');
    });

    it('preserves explicit keep override in createDefaultSettings', () => {
        const settings = createDefaultSettings({ capsulePersistMode: 'keep' });
        expect(settings.capsulePersistMode).toBe('keep');
    });

    it('defaults missing or invalid capsulePersistMode to auto_hide in normalizeSettings', () => {
        expect(normalizeSettings({}).capsulePersistMode).toBe('auto_hide');
        expect(normalizeSettings({ capsulePersistMode: 'unknown_mode' }).capsulePersistMode).toBe(
            'auto_hide',
        );
        expect(normalizeSettings({ capsulePersistMode: 'auto_hide' }).capsulePersistMode).toBe(
            'auto_hide',
        );
        expect(normalizeSettings({ capsulePersistMode: 'keep' }).capsulePersistMode).toBe('keep');
    });
});
