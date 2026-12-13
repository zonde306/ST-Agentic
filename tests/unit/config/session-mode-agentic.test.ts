import { describe, expect, it } from 'vitest';
import { normalizeAgentProfile } from '@/core/config';
import { isAgenticSession, isTrajectorySession } from '@/core/types';

describe('sessionMode · agentic', () => {
    it('round-trips each of the three modes', () => {
        for (const mode of ['persistent', 'agentic', 'ephemeral'] as const) {
            expect(normalizeAgentProfile({ sessionMode: mode }).sessionMode).toBe(mode);
        }
    });

    it('falls back to persistent for unknown values (whitelist, not negation)', () => {
        for (const raw of ['bogus', '', 'Agentic', 'AGENTIC', 42, null, undefined]) {
            expect(normalizeAgentProfile({ sessionMode: raw }).sessionMode).toBe('persistent');
        }
    });

    it('classifies modes for the two independent gates', () => {
        expect(isTrajectorySession('persistent')).toBe(true);
        expect(isTrajectorySession('agentic')).toBe(true);
        expect(isTrajectorySession('ephemeral')).toBe(false);

        // Compression tools are only exposed to the agentic mode, never to plain persistent.
        expect(isAgenticSession('agentic')).toBe(true);
        expect(isAgenticSession('persistent')).toBe(false);
        expect(isAgenticSession('ephemeral')).toBe(false);
        expect(isAgenticSession(undefined)).toBe(false);
    });

    it('never lets a non-trajectory mode look like a trajectory session', () => {
        // Guards against the `mode !== 'ephemeral'` shorthand creeping back in.
        const nonTrajectory = (['ephemeral'] as const).filter((mode) => isTrajectorySession(mode));
        expect(nonTrajectory).toEqual([]);
    });
});
