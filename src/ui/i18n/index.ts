import { ASSISTANT_LOCALE_DICT } from './dict-assistant';
import { HOST_LOCALE_DICT } from './dict-host';
import { SESSION_LOCALE_DICT } from './dict-session';
import { SHELL_LOCALE_DICT } from './dict-shell';
import { STUDIO_LOCALE_DICT } from './dict-studio';
import { registerLocaleDictionary } from './runtime';

registerLocaleDictionary('host', HOST_LOCALE_DICT);
registerLocaleDictionary('shell', SHELL_LOCALE_DICT);
registerLocaleDictionary('assistant', ASSISTANT_LOCALE_DICT);
registerLocaleDictionary('session', SESSION_LOCALE_DICT);
registerLocaleDictionary('studio', STUDIO_LOCALE_DICT);

export * from './types';
export * from './runtime';
export {
    ASSISTANT_LOCALE_DICT,
    HOST_LOCALE_DICT,
    SESSION_LOCALE_DICT,
    SHELL_LOCALE_DICT,
    STUDIO_LOCALE_DICT,
};
