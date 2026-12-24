/**
 * Module: Settings > Kalender-Synchronisation > attendees
 * Purpose: the household's switch for the attendee sync (`calendar_sync_attendees`): household
 *          members on the attendee list of a synced event and its assignment follow each other.
 *          Off by default; the rules are in server/services/attendee-sync/.
 * Dependencies: lit-html, /settings/components.ts, /settings/preferences-cache.ts
 */
import { html } from 'lit-html';
import { t } from '/i18n.js';
import type { Markup } from '/utils/lit-draw.ts';
import { errorSentence } from '/utils/friendly-error.ts';
import { showToast } from '/utils/toast-show.ts';
import { bindInstantSwitch, settingSwitchRowTemplate } from '/settings/components.ts';
import { getPreferences, savePreferences } from '/settings/preferences-cache.ts';

const SWITCH_ID = 'sync-attendees';

/** The section, its switch locked until the stored value is known. */
export function attendeesSection(): Markup {
  return html`
    <section class="settings-section">
      <h2 class="settings-section__title">${t('settings.sync.attendeesTitle')}</h2>
      <div class="row-carrier settings-group">${settingSwitchRowTemplate({
        label: t('settings.sync.attendeesLabel'),
        checked: false,
        attrs: { id: SWITCH_ID, disabled: true, 'aria-describedby': `${SWITCH_ID}-hint` },
      })}</div>
      <p class="form-hint settings-group__footer" id="${SWITCH_ID}-hint">${t('settings.sync.attendeesHint')}</p>
      <p class="form-hint settings-group__footer">${t('settings.sync.attendeesHintMore')}</p>
    </section>`;
}

/** Shows the stored value and saves a change at once. */
export async function bindAttendeesSwitch(container: HTMLElement): Promise<void> {
  const input = container.querySelector<HTMLInputElement>(`#${SWITCH_ID}`);
  if (!input) return;
  bindInstantSwitch(input, {
    save: (checked) => savePreferences({ calendar_sync_attendees: checked }),
    savedMessage: t('settings.sync.attendeesSaved'),
  });
  try {
    input.checked = (await getPreferences()).calendar_sync_attendees === true;
    input.disabled = false;
  } catch (error) {
    // Stays locked: an unknown value must not look like "off" and be saved over.
    showToast(errorSentence(error), 'danger');
  }
}
