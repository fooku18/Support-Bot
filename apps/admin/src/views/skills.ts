import {
  MAX_CHANNEL_SKILLS,
  MAX_SKILL_DESCRIPTION_CHARS,
  MAX_SKILL_INSTRUCTIONS_CHARS,
  MAX_WORKSPACE_SKILLS,
  type SkillScope,
} from '../generated/skills.js';
import type { StoredSkill } from '../skills-store.js';
import type { Channel, Installation } from '../store.js';
import {
  confirmButton,
  csrfField,
  html,
  icon,
  lamp,
  page,
  postButton,
  time,
  type PageContext,
  type PageOptions,
} from './html.js';
import { workspaceOptions } from './pages.js';

export function skillsPage(
  context: PageContext,
  installation: Installation,
  skills: StoredSkill[],
  channelCounts: Map<string, number>,
  isAdmin: boolean,
  channelNames: Map<string, string>,
): string {
  const base = `/workspaces/${installation.teamId}/skills`;
  const rows = skills.map((skill) => {
    const count = channelCounts.get(skill.id) ?? 0;
    const scopeText =
      skill.channelId !== null
        ? `#${channelNames.get(skill.channelId) ?? skill.channelId} only`
        : skill.scope === 'all_channels'
          ? 'All channels'
          : count === 1
            ? '1 channel'
            : `${count} channels`;
    return html`<div class="row">
      <span class="row-ic">${icon('prompt')}</span>
      <div class="row-main">
        <div class="row-title">
          <a href="${base}/${skill.id}">${skill.slug}</a>
          <span class="badge">${scopeText}</span>
        </div>
        <div class="row-meta">
          <span>${skill.description}</span>
          <span>Updated ${time(skill.updatedAt)}</span>
        </div>
      </div>
      <div class="row-side">${skill.enabled ? lamp('live', 'On') : lamp('idle', 'Off')}</div>
      ${
        isAdmin
          ? html`<div class="row-actions">
              ${
                skill.enabled
                  ? postButton(
                      `${base}/${skill.id}`,
                      'Turn off',
                      context.csrf,
                      {
                        action: 'toggle',
                        enabled: 'false',
                        expectedRevision: String(skill.revision),
                      },
                      'quiet',
                      { icon: 'disable', iconOnly: true, tone: 'stop' },
                    )
                  : postButton(
                      `${base}/${skill.id}`,
                      'Turn on',
                      context.csrf,
                      {
                        action: 'toggle',
                        enabled: 'true',
                        expectedRevision: String(skill.revision),
                      },
                      'primary',
                      { icon: 'enable', iconOnly: true, tone: 'go' },
                    )
              }
            </div>`
          : html``
      }
    </div>`;
  });
  const options: PageOptions = {
    ...workspaceOptions(
      installation,
      'skills',
      `Skills of ${installation.teamName || installation.teamId}`,
    ),
    ...(isAdmin
      ? {
          actions: html`<a class="button" href="${base}/new">${icon('plus')}New skill</a>`,
        }
      : {}),
  };
  return page(
    'Skills',
    context,
    html`<p class="lead">
        Reusable procedural playbooks the assistant can load on demand. Up to
        ${MAX_WORKSPACE_SKILLS} skills per workspace and ${MAX_CHANNEL_SKILLS} active skills per
        channel.
      </p>
      <div class="notice" role="note">
        <div>
          Skills are ordinary non-secret configuration distributed to the agent, Slack adapter and
          tool runtime, and kept in audit and configuration history. Never put credentials or
          confidential data in a skill.
        </div>
      </div>
      ${
        isAdmin
          ? ''
          : html`<p class="muted small">
              Administrators manage the workspace skill library.
              ${
                context.signedIn
                  ? "You can assign selected-channel skills on each channel's Tools tab."
                  : "Sign in to assign selected-channel skills on each channel's Tools tab."
              }
            </p>`
      }
      <section class="card">
        <div class="list">
          ${
            rows.length > 0
              ? rows
              : html`<p class="empty">
                  No skills
                  yet.${isAdmin ? html` <a href="${base}/new">Create the first skill</a>.` : ''}
                </p>`
          }
        </div>
      </section>`,
    options,
  );
}

export function skillFormPage(
  context: PageContext,
  installation: Installation,
  skill: StoredSkill | null,
  canEdit: boolean,
  draft?: {
    slug?: string;
    description?: string;
    instructions?: string;
    scope?: SkillScope;
    enabled?: boolean;
    expectedRevision?: number | string;
  },
  channel: Channel | null = null,
): string {
  const base = `/workspaces/${installation.teamId}/skills`;
  const channelName = channel === null ? '' : `#${channel.name || channel.channelId}`;
  const cancel =
    channel === null
      ? base
      : `/workspaces/${installation.teamId}/channels/${channel.channelId}/tools`;
  const slug = draft?.slug ?? skill?.slug ?? '';
  const description = draft?.description ?? skill?.description ?? '';
  const instructions = draft?.instructions ?? skill?.instructions ?? '';
  const scope: SkillScope = draft?.scope ?? skill?.scope ?? 'selected_channels';
  const enabled = draft?.enabled ?? skill?.enabled ?? true;
  const heading = skill === null ? 'New skill' : skill.slug;
  const action = skill === null ? base : `${base}/${skill.id}`;
  const options: PageOptions = {
    ...workspaceOptions(installation, 'skills', `${heading} · Skills`),
    crumbs: [
      ['Workspaces', '/workspaces'],
      [installation.teamName || installation.teamId, `/workspaces/${installation.teamId}/channels`],
      ['Skills', base],
    ],
  };

  if (!canEdit && skill !== null) {
    return page(
      heading,
      context,
      html`<section class="card">
        <div class="card-h">
          <h2>${skill.slug}</h2>
          <p>
            ${
              channel !== null
                ? `${channelName} only`
                : skill.scope === 'all_channels'
                  ? 'All channels'
                  : 'Selected channels'
            }
            · ${skill.enabled ? 'On' : 'Off'} · Updated ${time(skill.updatedAt)}
          </p>
        </div>
        <div class="card-b stack">
          <div>
            <strong>Description</strong>
            <p>${skill.description}</p>
          </div>
          <div>
            <strong>Instructions</strong>
            <pre>${skill.instructions}</pre>
          </div>
        </div>
      </section>`,
      options,
    );
  }

  return page(
    heading,
    context,
    html`<form class="card" method="post" action="${action}">
        <div class="card-h">
          <h2>${icon('prompt')}${skill === null ? 'Create skill' : 'Edit skill'}</h2>
          <p>
            Ordinary non-secret configuration: never put credentials or confidential data in a
            skill. Skills never grant extra tool permissions.
          </p>
        </div>
        <div class="card-b stack">
          ${csrfField(context.csrf)}
          ${
            skill === null && channel !== null
              ? html`<input type="hidden" name="channelId" value="${channel.channelId}" />`
              : ''
          }
          ${
            skill === null
              ? ''
              : html`<input
                  type="hidden"
                  name="expectedRevision"
                  value="${draft?.expectedRevision ?? skill.revision}"
                />`
          }
          <label class="field"
            >Slug
            <input
              name="slug"
              value="${slug}"
              pattern="[a-z0-9]([a-z0-9\\-]{0,62}[a-z0-9])?"
              maxlength="64"
              placeholder="e.g. incident-triage"
              required
          /></label>
          <p class="muted small">
            1 to 64 lowercase ASCII letters, digits or hyphens. The model passes this slug to
            <code>load_skill</code>.
          </p>
          <label class="field"
            >Description
            <input
              name="description"
              value="${description}"
              maxlength="${MAX_SKILL_DESCRIPTION_CHARS}"
              placeholder="When should the assistant load this skill?"
              required
          /></label>
          <p class="muted small">
            Single line, up to ${MAX_SKILL_DESCRIPTION_CHARS} characters. Shown in the channel's
            <code>&lt;available_skills&gt;</code> catalog.
          </p>
          <label class="field"
            >Instructions
            <textarea
              name="instructions"
              rows="14"
              maxlength="${MAX_SKILL_INSTRUCTIONS_CHARS}"
              required
            >
${instructions}</textarea>
          </label>
          <p class="muted small">
            Markdown procedures returned by <code>load_skill</code>. Up to
            ${MAX_SKILL_INSTRUCTIONS_CHARS} characters.
          </p>
          ${
            channel !== null
              ? html`<p>
                  Belongs to <strong>${channelName}</strong>: active only there, and members of that
                  channel can edit it.
                </p>`
              : html`<label class="field"
                    >Scope
                    <select name="scope">
                      <option
                        value="selected_channels"
                        ${scope === 'selected_channels' ? 'selected' : ''}
                      >
                        Selected channels
                      </option>
                      <option value="all_channels" ${scope === 'all_channels' ? 'selected' : ''}>
                        All channels in this workspace
                      </option>
                    </select>
                  </label>
                  <p class="muted small">
                    Switching to <strong>All channels</strong> clears individual channel selections
                    and applies to every enabled channel. Editing an all-channels skill rotates
                    active threads across the workspace.
                  </p>`
          }
          <div class="choice">
            <input type="hidden" name="enabled" value="false" />
            <input
              type="checkbox"
              id="skill-enabled"
              name="enabled"
              value="true"
              ${enabled ? 'checked' : ''}
            />
            <label class="choice-main" for="skill-enabled">
              <span class="choice-title">Enabled</span>
              <span class="choice-sub"
                >Turn off to pause this skill without losing its channel assignments.</span
              >
            </label>
          </div>
        </div>
        <div class="card-f">
          <a class="button quiet" href="${cancel}">Cancel</a>
          <button type="submit">
            ${icon('save')}${skill === null ? 'Create skill' : 'Save skill'}
          </button>
        </div>
      </form>
      ${
        skill === null
          ? ''
          : html`<section class="card">
              <div class="row">
                <div class="row-main">
                  <div class="row-title">Delete this skill</div>
                  <div class="row-meta">
                    ${
                      channel === null
                        ? 'Removes the skill and all of its channel assignments immediately.'
                        : `Removes the skill from ${channelName} immediately.`
                    }
                  </div>
                </div>
                ${confirmButton(
                  `${base}/${skill.id}/delete`,
                  'Delete skill',
                  `Delete ${skill.slug}? Active threads that loaded it will start fresh on the next turn.`,
                  context.csrf,
                  { expectedRevision: String(skill.revision) },
                )}
              </div>
            </section>`
      }`,
    options,
  );
}
