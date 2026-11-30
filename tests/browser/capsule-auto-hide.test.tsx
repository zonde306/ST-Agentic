import { afterEach, describe, expect, it } from 'vitest';
import type { BackgroundTaskStatus } from '@/core/types';
import {
    type AgenticCapsuleElement,
    registerAgenticCapsuleElement,
} from '@/ui/capsule';

function makeTask(state: BackgroundTaskStatus['state']): BackgroundTaskStatus {
    return {
        taskId: `browser_task_${state}`,
        target: { messageId: 1, swipeId: 0 },
        phase: 'after_turn',
        barrier: 'none',
        agentProfileId: 'ag_bg',
        label: 'Browser BG Task',
        state,
        startedAt: Date.now(),
    };
}

describe('<agentic-capsule> browser auto-hide visibility (#3)', () => {
    const mounted: Element[] = [];

    afterEach(() => {
        while (mounted.length > 0) {
            mounted.pop()?.remove();
        }
    });

    it('hides with hidden=true, data-hidden="true", display:none, and zero rect when idle or done without active tasks, and stays visible for active/interrupted/error states', () => {
        registerAgenticCapsuleElement();

        const hostCss = document.createElement('style');
        hostCss.textContent = `
            agentic-capsule { display: block; width: 100%; margin: 6px 0; }
            agentic-capsule[hidden], agentic-capsule[data-hidden="true"] { display: none !important; margin: 0 !important; }
        `;
        document.head.appendChild(hostCss);
        mounted.push(hostCss);

        const capsule = document.createElement('agentic-capsule') as AgenticCapsuleElement;
        document.body.appendChild(capsule);
        mounted.push(capsule);

        // Default status='idle' + persistMode='auto_hide' -> completely hidden
        expect(capsule.persistMode).toBe('auto_hide');
        expect(capsule.hidden).toBe(true);
        expect(capsule.getAttribute('data-hidden')).toBe('true');
        expect(window.getComputedStyle(capsule).display).toBe('none');
        expect(capsule.getBoundingClientRect().height).toBe(0);

        // status='idle' under persistMode='keep' -> still hidden
        capsule.setState({ persistMode: 'keep', status: 'idle', backgroundTasks: [] });
        expect(capsule.hidden).toBe(true);
        expect(capsule.getAttribute('data-hidden')).toBe('true');
        expect(window.getComputedStyle(capsule).display).toBe('none');

        // status='done' with no active tasks under auto_hide -> hidden
        capsule.setState({ persistMode: 'auto_hide', status: 'done', backgroundTasks: [] });
        expect(capsule.hidden).toBe(true);
        expect(capsule.getAttribute('data-hidden')).toBe('true');
        expect(window.getComputedStyle(capsule).display).toBe('none');

        // Visible states
        for (const status of [
            'retrieving',
            'streaming',
            'retrying',
            'background-running',
            'interrupted',
            'error',
        ] as const) {
            capsule.setState({ persistMode: 'auto_hide', status, backgroundTasks: [] });
            expect(capsule.hidden, `status=${status}`).toBe(false);
            expect(capsule.getAttribute('data-hidden'), `status=${status}`).toBe('false');
            expect(window.getComputedStyle(capsule).display, `status=${status}`).toBe('block');
            expect(capsule.getBoundingClientRect().height, `status=${status}`).toBeGreaterThan(0);
        }

        // status='done' WITH an active task -> visible
        capsule.setState({
            persistMode: 'auto_hide',
            status: 'done',
            backgroundTasks: [makeTask('running')],
        });
        expect(capsule.hidden).toBe(false);
        expect(capsule.getAttribute('data-hidden')).toBe('false');
        expect(window.getComputedStyle(capsule).display).toBe('block');

        // Task completes -> auto-hides again
        capsule.setState({
            persistMode: 'auto_hide',
            status: 'done',
            backgroundTasks: [makeTask('completed')],
        });
        expect(capsule.hidden).toBe(true);
        expect(capsule.getAttribute('data-hidden')).toBe('true');
        expect(window.getComputedStyle(capsule).display).toBe('none');
    });
});
