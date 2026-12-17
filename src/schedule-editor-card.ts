import { LitElement, html, css, TemplateResult, nothing } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import { AutomationBinding, CardConfig, EntityTarget, GroupedBlock, HomeAssistant, ScheduleDays, ScheduleRecord, WEEKDAYS, Weekday } from "./types";
import { createSchedule, daysOf, deleteSchedule, errorMessage, groupedBlocks, listSchedules, scheduleEntitiesFingerprint, targetCount, updateSchedule, emptyDays } from "./schedule-api";
import { deleteBinding, getBinding, saveBinding } from "./automation-api";
import { DEFAULT_COLOR, getColors, setColor } from "./user-data-api";
import { currentMinutesInZone, formatClock, hasOverlap, percentOfDay, todayWeekdayInZone, toMinutes, usesAmPm } from "./time-utils";
import { dayPill, localize, localizePlural, TranslationKey, weekdayName } from "./localize/localize";

// Names longer than this get a wider minimum before the action buttons give
// up their spot beside the name (see .lead.long in the styles).
const LONG_NAME_CHARS = 40;

interface NewGroupDraft {
  from: string;
  to: string;
  days: Set<Weekday>;
}

function blockKey(from: string, to: string): string {
  return `${from}|${to}`;
}

@customElement("schedule-editor-card")
export class ScheduleEditorCard extends LitElement {
  @property({ attribute: false }) hass!: HomeAssistant;
  @state() private config!: CardConfig;
  @state() private schedules: ScheduleRecord[] = [];
  @state() private loading = true;
  @state() private error: string | null = null;
  @state() private expandedTimelines: Set<string> = new Set();
  @state() private editingGroup: { scheduleId: string; key: string } | null = null;
  @state() private editBlockDraft: { from: string; to: string } = { from: "00:00", to: "00:30" };
  @state() private newGroupDrafts: Record<string, NewGroupDraft> = {};
  /** Schedule whose "add block" row is open - one at a time, since HA's
   * time picker is too tall to show under every schedule at once. */
  @state() private addingFor: string | null = null;
  @state() private expandedBindings: Set<string> = new Set();
  // undefined = not fetched yet, null = fetched, no binding exists.
  @state() private bindings: Record<string, AutomationBinding | null | undefined> = {};
  @state() private editingIconFor: string | null = null;
  @state() private colors: Record<string, string> = {};

  private nowTimer?: number;
  // Placeholder until connectedCallback can consult hass.config.time_zone;
  // todayWeekdayInZone/currentMinutesInZone fall back to the browser's own
  // zone if hass isn't ready yet, so this is never actually wrong, just
  // momentarily using the fallback rather than the server's real zone.
  private todayWeekday: Weekday = "monday";
  // See scheduleEntitiesFingerprint / updated() below - lets an external
  // change (another tab, the Helpers UI, a second card instance) show up
  // here without a manual page refresh.
  private lastScheduleFingerprint = "";

  setConfig(config: CardConfig): void {
    this.config = { type: config.type, title: config.title, entities: config.entities };
  }

  getCardSize(): number {
    return 2 + this.schedules.length * 2;
  }

  static getConfigElement(): HTMLElement {
    return document.createElement("schedule-editor-card-editor");
  }

  static getStubConfig(): CardConfig {
    return { type: "custom:schedule-editor-card" };
  }

  connectedCallback(): void {
    super.connectedCallback();
    this.refresh();
    this.todayWeekday = todayWeekdayInZone(this.hass?.config?.time_zone);
    getColors(this.hass)
      .then((colors) => (this.colors = colors))
      .catch((e) => (this.error = errorMessage(e)));
    // Re-render the "now" line every minute; no need to re-fetch schedules for this.
    this.nowTimer = window.setInterval(() => {
      this.todayWeekday = todayWeekdayInZone(this.hass?.config?.time_zone);
      this.requestUpdate();
    }, 60_000);
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    if (this.nowTimer) window.clearInterval(this.nowTimer);
  }

  protected updated(changedProperties: Map<string, unknown>): void {
    super.updated(changedProperties);
    if (changedProperties.has("hass") && this.hass) {
      const fingerprint = scheduleEntitiesFingerprint(this.hass);
      if (fingerprint !== this.lastScheduleFingerprint) {
        this.lastScheduleFingerprint = fingerprint;
        this.refresh();
      }
    }
  }

  private async refresh(): Promise<void> {
    this.loading = true;
    this.error = null;
    try {
      const all = await listSchedules(this.hass);
      const wanted = this.config.entities;
      this.schedules = wanted
        ? all.filter((s) => wanted.includes(`schedule.${s.id}`))
        : all;
    } catch (e) {
      this.error = errorMessage(e);
    } finally {
      this.loading = false;
    }
    this.loadAllBindings();
  }

  /**
   * The "controls" plug icon needs to show as bound (or not) for every
   * schedule as soon as the card loads, not just for whichever one you
   * happen to open - fetch all of them up front rather than lazily on
   * panel-open (a real bug: without this, the highlight only ever appeared
   * after clicking into a schedule's panel at least once that session, so
   * it looked like the binding itself was forgotten on every refresh).
   */
  private async loadAllBindings(): Promise<void> {
    const results = await Promise.allSettled(
      this.schedules.map(async (s) => [s.id, await getBinding(this.hass, s.id)] as const)
    );
    const next = { ...this.bindings };
    for (const r of results) {
      if (r.status === "fulfilled") {
        const [id, binding] = r.value;
        next[id] = binding;
      }
    }
    this.bindings = next;
  }

  private t(key: TranslationKey, vars?: Record<string, string | number>): string {
    return localize(this.hass, key, vars);
  }

  private dayName(day: Weekday): string {
    return weekdayName(this.hass, day, "short");
  }

  private entityIdFor(scheduleId: string): string {
    return `schedule.${scheduleId}`;
  }

  private stateOf(scheduleId: string): string | undefined {
    return this.hass?.states?.[this.entityIdFor(scheduleId)]?.state;
  }

  private draftFor(scheduleId: string): NewGroupDraft {
    return this.newGroupDrafts[scheduleId] ?? { from: "00:00", to: "00:30", days: new Set() };
  }

  private updateDraftTime(scheduleId: string, patch: Partial<Pick<NewGroupDraft, "from" | "to">>): void {
    this.newGroupDrafts = {
      ...this.newGroupDrafts,
      [scheduleId]: { ...this.draftFor(scheduleId), ...patch },
    };
  }

  private toggleDraftDay(scheduleId: string, day: Weekday): void {
    const current = this.draftFor(scheduleId);
    const nextDays = new Set(current.days);
    if (nextDays.has(day)) nextDays.delete(day);
    else nextDays.add(day);
    this.newGroupDrafts = { ...this.newGroupDrafts, [scheduleId]: { ...current, days: nextDays } };
  }

  private toggleTimeline(scheduleId: string): void {
    const next = new Set(this.expandedTimelines);
    if (next.has(scheduleId)) next.delete(scheduleId);
    else next.add(scheduleId);
    this.expandedTimelines = next;
  }

  private colorOf(scheduleId: string): string {
    return this.colors[scheduleId] ?? DEFAULT_COLOR;
  }

  private async handleColorChange(scheduleId: string, color: string): Promise<void> {
    const previous = this.colors;
    this.colors = { ...this.colors, [scheduleId]: color };
    try {
      await setColor(this.hass, scheduleId, color);
    } catch (e) {
      this.error = errorMessage(e);
      this.colors = previous;
    }
  }

  private toggleIconEditor(scheduleId: string): void {
    this.editingIconFor = this.editingIconFor === scheduleId ? null : scheduleId;
  }

  private async handleIconChange(record: ScheduleRecord, icon: string): Promise<void> {
    this.editingIconFor = null;
    try {
      const updated = await updateSchedule(this.hass, record.id, record.name, icon, daysOf(record));
      this.schedules = this.schedules.map((s) => (s.id === record.id ? updated : s));
    } catch (e) {
      this.error = errorMessage(e);
    }
  }

  private async toggleBindingPanel(scheduleId: string): Promise<void> {
    const next = new Set(this.expandedBindings);
    if (next.has(scheduleId)) {
      next.delete(scheduleId);
      this.expandedBindings = next;
      return;
    }
    next.add(scheduleId);
    this.expandedBindings = next;
    if (this.bindings[scheduleId] === undefined) {
      try {
        const binding = await getBinding(this.hass, scheduleId);
        this.bindings = { ...this.bindings, [scheduleId]: binding };
      } catch (e) {
        this.error = errorMessage(e);
      }
    }
  }

  private async handleBindingChange(record: ScheduleRecord, patch: Partial<AutomationBinding>): Promise<void> {
    const current = this.bindings[record.id] ?? { entities: { entity_id: [] }, recheckMinutes: 0, conditionEntities: [] };
    const next: AutomationBinding = { ...current, ...patch };
    // Optimistic update so the picker doesn't visually snap back while the
    // save is in flight.
    this.bindings = { ...this.bindings, [record.id]: next };
    try {
      await saveBinding(this.hass, record.id, record.name, next);
    } catch (e) {
      this.error = errorMessage(e);
      // Revert on failure rather than leave the UI claiming a save that didn't happen.
      this.bindings = { ...this.bindings, [record.id]: current };
    }
  }

  private async handleAddSchedule(): Promise<void> {
    const name = window.prompt(this.t("editor.prompt_new_name"));
    if (!name) return;
    try {
      const created = await createSchedule(this.hass, name, "mdi:calendar-clock", emptyDays());
      this.schedules = [...this.schedules, created];
    } catch (e) {
      this.error = errorMessage(e);
    }
  }

  private async handleDuplicate(record: ScheduleRecord): Promise<void> {
    const name = window.prompt(this.t("editor.prompt_duplicate_name"), this.t("editor.duplicate_default_name", { name: record.name }));
    if (!name) return;
    try {
      const created = await createSchedule(this.hass, name, record.icon, daysOf(record));
      this.schedules = [...this.schedules, created];
    } catch (e) {
      this.error = errorMessage(e);
    }
  }

  private async handleDelete(record: ScheduleRecord): Promise<void> {
    if (!window.confirm(this.t("editor.confirm_delete", { name: record.name }))) return;
    try {
      // Delete the bound automation first (if any) - an orphaned automation
      // pointing at a since-deleted schedule entity would silently do
      // nothing, which is a worse failure mode than a slightly slower delete.
      await deleteBinding(this.hass, record.id);
      await deleteSchedule(this.hass, record.id);
      this.schedules = this.schedules.filter((s) => s.id !== record.id);
    } catch (e) {
      this.error = errorMessage(e);
    }
  }

  private async persistAllDays(record: ScheduleRecord, days: ScheduleDays): Promise<void> {
    try {
      const updated = await updateSchedule(this.hass, record.id, record.name, record.icon, days);
      this.schedules = this.schedules.map((s) => (s.id === record.id ? updated : s));
    } catch (e) {
      this.error = errorMessage(e);
    }
  }

  private handleStartEditGroup(record: ScheduleRecord, group: GroupedBlock): void {
    this.editingGroup = { scheduleId: record.id, key: blockKey(group.from, group.to) };
    this.editBlockDraft = { from: group.from.slice(0, 5), to: group.to.slice(0, 5) };
  }

  private handleCancelEditGroup(): void {
    this.editingGroup = null;
  }

  /** Editing a group's time changes it for every day currently in that
   * group, in one combined write - not one write per day. */
  private async handleSaveEditGroup(record: ScheduleRecord, group: GroupedBlock): Promise<void> {
    const from = `${this.editBlockDraft.from}:00`;
    const to = `${this.editBlockDraft.to}:00`;
    if (toMinutes(from) >= toMinutes(to)) {
      this.error = this.t("editor.error_start_before_end");
      return;
    }
    const newDays = daysOf(record);
    for (const day of group.days) {
      const withoutOld = newDays[day].filter((b) => blockKey(b.from, b.to) !== blockKey(group.from, group.to));
      const candidate = [...withoutOld, { from, to }];
      if (hasOverlap(candidate)) {
        this.error = this.t("editor.error_overlap", { day: this.dayName(day) });
        return;
      }
      newDays[day] = candidate;
    }
    this.error = null;
    this.editingGroup = null;
    await this.persistAllDays(record, newDays);
  }

  private async handleDeleteGroup(record: ScheduleRecord, group: GroupedBlock): Promise<void> {
    const newDays = daysOf(record);
    for (const day of group.days) {
      newDays[day] = newDays[day].filter((b) => blockKey(b.from, b.to) !== blockKey(group.from, group.to));
    }
    await this.persistAllDays(record, newDays);
  }

  /** Toggling a day pill only ever touches that one day's array. */
  private async handleToggleGroupDay(record: ScheduleRecord, group: GroupedBlock, day: Weekday): Promise<void> {
    const days = daysOf(record);
    const alreadyIncluded = group.days.includes(day);
    let nextForDay;
    if (alreadyIncluded) {
      nextForDay = days[day].filter((b) => blockKey(b.from, b.to) !== blockKey(group.from, group.to));
    } else {
      nextForDay = [...days[day], { from: group.from, to: group.to }];
      if (hasOverlap(nextForDay)) {
        this.error = this.t("editor.error_overlap", { day: this.dayName(day) });
        return;
      }
    }
    this.error = null;
    const newDays = { ...days, [day]: nextForDay };
    await this.persistAllDays(record, newDays);
  }

  private async handleAddGroup(record: ScheduleRecord): Promise<void> {
    const draft = this.draftFor(record.id);
    const from = `${draft.from}:00`;
    const to = `${draft.to}:00`;
    if (toMinutes(from) >= toMinutes(to)) {
      this.error = this.t("editor.error_start_before_end");
      return;
    }
    if (draft.days.size === 0) {
      this.error = this.t("editor.error_pick_day");
      return;
    }
    const newDays = daysOf(record);
    for (const day of draft.days) {
      const candidate = [...newDays[day], { from, to }];
      if (hasOverlap(candidate)) {
        this.error = this.t("editor.error_overlap", { day: this.dayName(day) });
        return;
      }
      newDays[day] = candidate;
    }
    this.error = null;
    this.newGroupDrafts = { ...this.newGroupDrafts, [record.id]: { from: "00:00", to: "00:30", days: new Set() } };
    this.addingFor = null;
    await this.persistAllDays(record, newDays);
  }

  render(): TemplateResult {
    if (this.loading) {
      return html`<ha-card><div class="pad">${this.t("editor.loading")}</div></ha-card>`;
    }
    return html`
      <ha-card>
        <div class="header">
          <div class="title">${this.config.title ?? this.t("editor.title_default")}</div>
          <mwc-button @click=${this.handleAddSchedule}>${this.t("editor.new_schedule")}</mwc-button>
        </div>
        ${this.error ? html`<div class="error">${this.error}</div>` : nothing}
        ${this.schedules.length === 0
          ? html`<div class="pad">${this.t("common.no_schedules")}</div>`
          : this.schedules.map((record) => this.renderSchedule(record))}
      </ha-card>
    `;
  }

  private renderSchedule(record: ScheduleRecord): TemplateResult {
    const isOn = this.stateOf(record.id) === "on";
    const expanded = this.expandedTimelines.has(record.id);
    const bindingsOpen = this.expandedBindings.has(record.id);
    const groups = groupedBlocks(record);
    const binding = this.bindings[record.id];
    const boundCount = binding ? targetCount(binding.entities) : 0;
    return html`
      <div class="schedule">
        <div class="schedule-header">
          <span class="lead ${record.name.length > LONG_NAME_CHARS ? "long" : ""}">
            <ha-icon-button
              .label=${expanded ? this.t("editor.hide_weekly") : this.t("editor.show_weekly")}
              @click=${() => this.toggleTimeline(record.id)}
            >
              <ha-icon icon=${expanded ? "mdi:chevron-down" : "mdi:chevron-right"}></ha-icon>
            </ha-icon-button>
            <button
              class="icon-button"
              aria-label=${this.t("editor.change_icon")}
              title=${this.t("editor.change_icon")}
              @click=${() => this.toggleIconEditor(record.id)}
            >
              <ha-icon icon=${record.icon || "mdi:calendar-clock"}></ha-icon>
            </button>
            <span class="title-group">
              <span class="name">${record.name}</span>
              <span class="pill ${isOn ? "on" : "off"}">${isOn ? this.t("editor.state_active") : this.t("editor.state_idle")}</span>
            </span>
          </span>
          <span class="actions">
            <label class="color-swatch" title=${this.t("editor.change_color")} style="background:${this.colorOf(record.id)}">
              <input
                type="color"
                aria-label=${this.t("editor.change_color")}
                .value=${this.colorOf(record.id)}
                @input=${(e: Event) => this.handleColorChange(record.id, (e.target as HTMLInputElement).value)}
              />
            </label>
            <ha-icon-button
              .label=${boundCount > 0 ? localizePlural(this.hass, "editor.controls_count", boundCount) : this.t("editor.controls_none")}
              class=${boundCount > 0 ? "has-binding" : ""}
              @click=${() => this.toggleBindingPanel(record.id)}
            >
              <ha-icon icon="mdi:power-plug-outline"></ha-icon>
            </ha-icon-button>
            <ha-icon-button @click=${() => this.handleDuplicate(record)} .label=${this.t("editor.duplicate")}>
              <ha-icon icon="mdi:content-copy"></ha-icon>
            </ha-icon-button>
            <ha-icon-button @click=${() => this.handleDelete(record)} .label=${this.t("editor.delete")}>
              <ha-icon icon="mdi:delete"></ha-icon>
            </ha-icon-button>
          </span>
        </div>

        ${this.editingIconFor === record.id ? this.renderIconEditor(record) : nothing}
        ${bindingsOpen ? this.renderBindingPanel(record) : nothing}

        <div class="block-list">
          ${groups.length === 0
            ? html`<div class="muted">${this.t("editor.no_blocks")}</div>`
            : groups.map((g) => this.renderGroupChip(record, g))}
          ${this.renderAddGroupForm(record)}
        </div>

        ${expanded
          ? html`<div class="days">${WEEKDAYS.map((day) => this.renderDayRow(record, day))}</div>`
          : nothing}
      </div>
    `;
  }

  private renderIconEditor(record: ScheduleRecord): TemplateResult {
    return html`
      <div class="icon-editor">
        <ha-selector
          .hass=${this.hass}
          .selector=${{ icon: {} }}
          .value=${record.icon ?? ""}
          @value-changed=${(e: CustomEvent<{ value: string }>) => this.handleIconChange(record, e.detail.value)}
        ></ha-selector>
      </div>
    `;
  }

  private renderBindingPanel(record: ScheduleRecord): TemplateResult {
    const binding = this.bindings[record.id];
    if (binding === undefined) {
      return html`<div class="binding-panel muted">${this.t("editor.loading_controls")}</div>`;
    }
    const entities = binding?.entities ?? { entity_id: [] };
    const recheck = binding?.recheckMinutes ?? 0;
    const conditionEntities = binding?.conditionEntities ?? [];
    return html`
      <div class="binding-panel">
        <div class="binding-row">
          <span class="binding-label">${this.t("editor.controls")}</span>
          <ha-selector
            .hass=${this.hass}
            .selector=${{ target: { entity: { domain: ["switch", "light"] } } }}
            .value=${entities}
            @value-changed=${(e: CustomEvent<{ value: EntityTarget }>) =>
              this.handleBindingChange(record, { entities: e.detail.value })}
          ></ha-selector>
        </div>
        <div class="binding-row">
          <span class="binding-label">${this.t("editor.force_off_while")}</span>
          <ha-selector
            .hass=${this.hass}
            .selector=${{ entity: { domain: ["binary_sensor", "input_boolean"], multiple: true } }}
            .value=${conditionEntities}
            @value-changed=${(e: CustomEvent<{ value: string[] }>) =>
              this.handleBindingChange(record, { conditionEntities: e.detail.value })}
          ></ha-selector>
        </div>
        <div class="binding-row" ?hidden=${conditionEntities.length === 0}>
          <span class="binding-label"></span>
          <span class="muted">${this.t("editor.force_off_hint")}</span>
        </div>
        <div class="binding-row">
          <span class="binding-label">${this.t("editor.recheck_every")}</span>
          <input
            type="number"
            aria-label=${this.t("editor.recheck_aria")}
            min="0"
            max="60"
            .value=${String(recheck)}
            @change=${(e: Event) =>
              this.handleBindingChange(record, { recheckMinutes: Number((e.target as HTMLInputElement).value) })}
          />
          <span class="muted">${this.t("editor.recheck_hint")}</span>
        </div>
      </div>
    `;
  }

  private renderDayPills(
    activeDays: Weekday[],
    onToggle: (day: Weekday) => void
  ): TemplateResult {
    return html`
      <div class="day-pills">
        ${WEEKDAYS.map(
          (d) => html`
            <button
              class="day-pill ${activeDays.includes(d) ? "on" : ""}"
              title=${this.dayName(d)}
              aria-label=${this.dayName(d)}
              aria-pressed=${activeDays.includes(d)}
              @click=${() => onToggle(d)}
            >
              ${dayPill(this.hass, d)}
            </button>
          `
        )}
      </div>
    `;
  }

  /** A block time in the user's HA profile time format - 12- or 24-hour
   * (issue #8) - instead of always the raw 24-hour "HH:MM". */
  private clock(hms: string): string {
    return formatClock(hms, usesAmPm(this.hass?.locale));
  }

  /**
   * HA's own time picker rather than a native <input type="time">: the
   * native one shows 12- or 24-hour from the *browser's* locale, which can
   * disagree with the Time format the user picked in their HA profile
   * (issue #8). ha-time-input reads that profile setting. Drafts stay
   * "HH:MM"; the picker always reports "HH:MM:SS". A cleared field is
   * ignored (keeps the last time) so a block can never be saved without one.
   */
  private renderTimeInput(value: string, label: string, onChange: (hhmm: string) => void): TemplateResult {
    return html`
      <ha-selector
        class="time-input"
        .hass=${this.hass}
        .selector=${{ time: { no_second: true } }}
        .value=${`${value}:00`}
        .label=${label}
        .required=${true}
        @value-changed=${(e: CustomEvent<{ value?: string }>) => {
          const v = e.detail?.value;
          if (typeof v === "string" && /^\d{2}:\d{2}/.test(v)) onChange(v.slice(0, 5));
        }}
      ></ha-selector>
    `;
  }

  private renderGroupChip(record: ScheduleRecord, group: GroupedBlock): TemplateResult {
    const isEditing =
      this.editingGroup?.scheduleId === record.id &&
      this.editingGroup?.key === blockKey(group.from, group.to);

    const pills = this.renderDayPills(group.days, (day) => this.handleToggleGroupDay(record, group, day));

    if (isEditing) {
      return html`
        <div class="block-chip editing">
          ${this.renderTimeInput(this.editBlockDraft.from, this.t("editor.start"), (from) => (this.editBlockDraft = { ...this.editBlockDraft, from }))}
          <span>–</span>
          ${this.renderTimeInput(this.editBlockDraft.to, this.t("editor.end"), (to) => (this.editBlockDraft = { ...this.editBlockDraft, to }))}
          <button title=${this.t("editor.save")} aria-label=${this.t("editor.save")} @click=${() => this.handleSaveEditGroup(record, group)}>✓</button>
          <button title=${this.t("editor.cancel")} aria-label=${this.t("editor.cancel")} @click=${() => this.handleCancelEditGroup()}>×</button>
          ${pills}
        </div>
      `;
    }

    return html`
      <div class="block-chip">
        <button
          class="chip-text"
          title=${this.t("editor.click_to_edit")}
          aria-label=${this.t("editor.edit_block", { from: this.clock(group.from), to: this.clock(group.to) })}
          @click=${() => this.handleStartEditGroup(record, group)}
        >
          ${this.clock(group.from)}–${this.clock(group.to)}
        </button>
        ${pills}
        <button
          title=${this.t("editor.delete")}
          aria-label=${this.t("editor.delete_block", { from: this.clock(group.from), to: this.clock(group.to) })}
          @click=${() => this.handleDeleteGroup(record, group)}
        >
          ×
        </button>
      </div>
    `;
  }

  private renderAddGroupForm(record: ScheduleRecord): TemplateResult {
    if (this.addingFor !== record.id) {
      return html`
        <button class="add-block-toggle" @click=${() => (this.addingFor = record.id)}>${this.t("editor.add_block")}</button>
      `;
    }
    const draft = this.draftFor(record.id);
    return html`
      <div class="add-block">
        ${this.renderTimeInput(draft.from, this.t("editor.start"), (from) => this.updateDraftTime(record.id, { from }))}
        <span>${this.t("editor.to")}</span>
        ${this.renderTimeInput(draft.to, this.t("editor.end"), (to) => this.updateDraftTime(record.id, { to }))}
        ${this.renderDayPills([...draft.days], (day) => this.toggleDraftDay(record.id, day))}
        <mwc-button @click=${() => this.handleAddGroup(record)}>${this.t("editor.add")}</mwc-button>
        <mwc-button @click=${() => (this.addingFor = null)}>${this.t("editor.cancel")}</mwc-button>
      </div>
    `;
  }

  private renderDayRow(record: ScheduleRecord, day: Weekday): TemplateResult {
    const blocks = daysOf(record)[day];
    const isToday = day === this.todayWeekday;
    const nowPct = (currentMinutesInZone(this.hass?.config?.time_zone) / 1440) * 100;

    return html`
      <div class="day-row">
        <div class="day-label">${this.dayName(day)}</div>
        <div class="timeline">
          ${blocks.map(
            (b) => html`
              <div
                class="block"
                style="left:${percentOfDay(b.from)}%; width:${percentOfDay(b.to) - percentOfDay(b.from)}%"
                title="${this.clock(b.from)}–${this.clock(b.to)}"
              ></div>
            `
          )}
          ${isToday
            ? html`
                <div class="now-marker" style="left:${nowPct}%" title=${this.t("common.now")} aria-hidden="true"></div>
                <div class="now-line" style="left:${nowPct}%" aria-hidden="true"></div>
              `
            : nothing}
        </div>
      </div>
    `;
  }

  static styles = css`
    .header {
      display: flex;
      align-items: center;
      padding: 12px 16px 4px;
    }
    .title {
      font-size: 1.2em;
      font-weight: 500;
      flex: 1;
    }
    .pad {
      padding: 16px;
    }
    .error {
      margin: 0 16px 8px;
      padding: 8px;
      background: var(--error-color, #db4437);
      color: white;
      border-radius: 4px;
      font-size: 0.9em;
    }
    .schedule {
      padding: 8px 16px 16px;
      border-top: 1px solid var(--divider-color);
    }
    /* Wraps instead of overflowing (issue #10). The header is two groups:
       .lead (chevron, icon, name, pill) and .actions (colour + buttons).
       The actions move to a second line, right-aligned, when .lead can't
       get its flex-basis (~8em for the name) or its min-content (longest
       word + pill) beside them. Names over LONG_NAME_CHARS get a wider
       basis (~16em) so a long sentence isn't squeezed into a tall, narrow
       column. max-width: 100% caps .lead's automatic minimum, so a single
       absurdly long word breaks inside the card rather than overflowing. */
    .schedule-header {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 4px;
      padding: 4px 0 8px;
    }
    .lead {
      display: flex;
      align-items: center;
      gap: 4px;
      flex: 1 1 14em;
      max-width: 100%;
    }
    .lead.long {
      flex-basis: 22em;
    }
    .title-group {
      display: flex;
      align-items: center;
      gap: 8px;
      flex: 1 1 auto;
      min-width: 0;
    }
    .title-group .pill {
      flex-shrink: 0;
    }
    .name {
      font-weight: 500;
      min-width: 0;
      overflow-wrap: break-word;
    }
    .actions {
      display: flex;
      align-items: center;
      gap: 4px;
      margin-left: auto;
      flex-shrink: 0;
    }
    .pill {
      font-size: 0.75em;
      padding: 2px 8px;
      border-radius: 12px;
      background: var(--disabled-color, #bdbdbd);
      color: white;
    }
    .pill.on {
      background: var(--state-active-color, #2196f3);
    }
    .icon-button {
      border: none;
      background: none;
      cursor: pointer;
      padding: 8px;
      display: flex;
      align-items: center;
      color: inherit;
      border-radius: 50%;
    }
    .icon-button:hover {
      background: var(--secondary-background-color);
    }
    .icon-editor {
      padding: 4px 0 10px 40px;
      max-width: 320px;
    }
    .color-swatch {
      display: inline-flex;
      width: 20px;
      height: 20px;
      border-radius: 50%;
      border: 2px solid var(--divider-color);
      cursor: pointer;
      overflow: hidden;
      flex-shrink: 0;
      margin: 0 4px;
    }
    .color-swatch input[type="color"] {
      opacity: 0;
      width: 100%;
      height: 100%;
      cursor: pointer;
      border: none;
      padding: 0;
    }
    .has-binding {
      color: var(--state-active-color, #2196f3);
    }
    .binding-panel {
      display: flex;
      flex-direction: column;
      gap: 8px;
      padding: 4px 0 10px 40px;
    }
    .binding-row {
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .binding-row ha-selector {
      flex: 1;
      max-width: 480px;
    }
    .binding-label {
      font-size: 0.8em;
      color: var(--secondary-text-color);
      width: 90px;
      flex-shrink: 0;
    }
    .binding-row input[type="number"] {
      width: 60px;
    }
    .block-list {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px;
      padding-left: 40px;
    }
    .muted {
      color: var(--secondary-text-color);
      font-size: 0.85em;
    }
    .block-chip {
      display: flex;
      align-items: center;
      gap: 4px;
      background: var(--secondary-background-color);
      border-radius: 12px;
      padding: 2px 4px 2px 4px;
      font-size: 0.85em;
    }
    .chip-text {
      border: none;
      background: none;
      cursor: pointer;
      font: inherit;
      color: inherit;
      padding: 2px 4px;
    }
    .block-chip button {
      border: none;
      background: none;
      cursor: pointer;
      font-size: 1.1em;
      line-height: 1;
      color: var(--secondary-text-color);
    }
    .block-chip.editing {
      flex-wrap: wrap;
      padding: 2px 6px;
      gap: 6px;
    }
    .block-chip.editing .time-input,
    .add-block .time-input {
      display: inline-block;
    }
    .day-pills {
      display: flex;
      gap: 2px;
    }
    .day-pill {
      border: 1px solid var(--divider-color);
      background: none;
      color: var(--secondary-text-color);
      border-radius: 4px;
      width: 22px;
      height: 22px;
      font-size: 0.68em;
      line-height: 1;
      cursor: pointer;
      padding: 0;
    }
    .day-pill.on {
      background: var(--state-active-color, #2196f3);
      border-color: var(--state-active-color, #2196f3);
      color: white;
    }
    .add-block {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 4px;
      font-size: 0.85em;
    }
    .add-block-toggle {
      border: none;
      background: none;
      cursor: pointer;
      font: inherit;
      font-size: 0.85em;
      color: var(--primary-color);
      padding: 4px 0;
    }
    .days {
      display: flex;
      flex-direction: column;
      gap: 2px;
      padding-left: 40px;
      margin-top: 10px;
    }
    .day-row {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 2px 0;
    }
    .day-label {
      width: 32px;
      font-size: 0.8em;
      color: var(--secondary-text-color);
    }
    .timeline {
      position: relative;
      flex: 1;
      height: 16px;
      background: var(--divider-color);
      border-radius: 3px;
      overflow: visible;
    }
    .block {
      position: absolute;
      top: 0;
      bottom: 0;
      background: var(--state-active-color, #2196f3);
      border-radius: 3px;
      overflow: hidden;
    }
    /*
     * The "now" indicator deliberately does NOT look like a block (which is
     * a filled rectangle in --state-active-color): it's a thin red line with
     * a small triangle flag, the same visual language as a video-editor
     * playhead / Google Calendar's current-time line, so it can't be
     * mistaken for scheduled content even on an empty day.
     */
    .now-line {
      position: absolute;
      top: -2px;
      bottom: -2px;
      width: 1.5px;
      background: var(--now-line-color, var(--error-color, #ff5252));
      pointer-events: none;
    }
    .now-marker {
      position: absolute;
      top: -7px;
      width: 0;
      height: 0;
      border-left: 4px solid transparent;
      border-right: 4px solid transparent;
      border-top: 5px solid var(--now-line-color, var(--error-color, #ff5252));
      transform: translateX(-4px);
    }
  `;
}

declare global {
  interface HTMLElementTagNameMap {
    "schedule-editor-card": ScheduleEditorCard;
  }
  interface Window {
    customCards: Array<Record<string, unknown>>;
  }
}

window.customCards = window.customCards || [];
window.customCards.push({
  type: "schedule-editor-card",
  name: "Schedule Editor Card",
  description: "Create, edit, duplicate and delete native Home Assistant schedule helpers.",
});
