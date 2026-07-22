import type {
  ConnectorJsonObject,
  SourceDoc,
} from "@memory-cortex/connector-sdk";

import { calDavError } from "./errors.js";

interface CalendarProperty {
  readonly name: string;
  readonly value: string;
}

interface CalendarComponent {
  readonly type: "VEVENT" | "VTODO";
  readonly properties: readonly CalendarProperty[];
}

export interface NormalizeCalendarInput {
  readonly externalId: string;
  readonly source: string;
  readonly href: string;
  readonly etag: string;
  readonly calendarData: string;
  readonly observedAt: string;
}

export function normalizeCalendarResource(
  input: NormalizeCalendarInput,
): SourceDoc {
  const components = parseComponents(input.calendarData);
  if (components.length === 0) {
    throw calDavError("response-invalid", false);
  }
  const first = components[0];
  if (first === undefined) throw calDavError("response-invalid", false);
  const subject = property(first, "SUMMARY") ?? `${first.type} calendar item`;
  const organizer = mailAddress(property(first, "ORGANIZER"));
  const recipients = unique(
    components.flatMap((component) =>
      properties(component, "ATTENDEE")
        .map(mailAddress)
        .filter((value): value is string => value !== undefined),
    ),
  ).slice(0, 1_000);
  Object.freeze(recipients);
  const timestamp =
    parseCalendarTimestamp(property(first, "LAST-MODIFIED")) ??
    parseCalendarTimestamp(property(first, "DTSTAMP")) ??
    parseCalendarTimestamp(property(first, "DTSTART")) ??
    input.observedAt;
  const uids = unique(
    components
      .map((component) => property(component, "UID"))
      .filter((value): value is string => value !== undefined),
  );
  const metadata: ConnectorJsonObject = Object.freeze({
    provider: "caldav",
    href: input.href,
    etag: input.etag,
    componentTypes: Object.freeze(unique(components.map(({ type }) => type))),
    uids: Object.freeze(uids),
    recurring: components.some(
      (component) =>
        property(component, "RRULE") !== undefined ||
        property(component, "RECURRENCE-ID") !== undefined,
    ),
  });
  return Object.freeze({
    external_id: input.externalId,
    source: input.source,
    timestamp,
    ...(organizer === undefined ? {} : { author: organizer }),
    ...(recipients.length === 0 ? {} : { recipients }),
    subject,
    body: renderComponents(components),
    metadata,
  });
}

function parseComponents(calendarData: string): readonly CalendarComponent[] {
  if (
    calendarData.length === 0 ||
    calendarData.includes("\0") ||
    calendarData.length > 10_000_000
  ) {
    throw calDavError("response-invalid", false);
  }
  const normalized = calendarData.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const physical = normalized.split("\n");
  const lines: string[] = [];
  for (const line of physical) {
    if (/^[ \t]/u.test(line)) {
      const previous = lines.at(-1);
      if (previous === undefined) throw calDavError("response-invalid", false);
      lines[lines.length - 1] = previous + line.slice(1);
    } else {
      lines.push(line);
    }
  }

  const components: CalendarComponent[] = [];
  let activeType: CalendarComponent["type"] | undefined;
  let active: CalendarProperty[] = [];
  for (const line of lines) {
    if (line.length > 1_000_000) throw calDavError("response-too-large", false);
    const parsed = parseContentLine(line);
    if (parsed === undefined) continue;
    if (parsed.name === "BEGIN") {
      const type = parsed.value.toUpperCase();
      if (type === "VEVENT" || type === "VTODO") {
        if (activeType !== undefined)
          throw calDavError("response-invalid", false);
        activeType = type;
        active = [];
      }
      continue;
    }
    if (parsed.name === "END") {
      if (
        activeType !== undefined &&
        parsed.value.toUpperCase() === activeType
      ) {
        components.push(
          Object.freeze({
            type: activeType,
            properties: Object.freeze(active),
          }),
        );
        if (components.length > 10_000) {
          throw calDavError("response-too-large", false);
        }
        activeType = undefined;
        active = [];
      }
      continue;
    }
    if (activeType !== undefined) active.push(parsed);
  }
  if (activeType !== undefined) throw calDavError("response-invalid", false);
  return Object.freeze(components);
}

function parseContentLine(line: string): CalendarProperty | undefined {
  if (line.trim().length === 0) return undefined;
  const colon = findValueColon(line);
  if (colon < 1) throw calDavError("response-invalid", false);
  const declaration = line.slice(0, colon);
  const semicolon = declaration.indexOf(";");
  const rawName = semicolon < 0 ? declaration : declaration.slice(0, semicolon);
  const name = rawName.trim().toUpperCase();
  if (!/^[A-Z0-9-]{1,128}$/u.test(name)) {
    throw calDavError("response-invalid", false);
  }
  return Object.freeze({
    name,
    value: decodeICalendarText(line.slice(colon + 1)),
  });
}

function findValueColon(value: string): number {
  let quoted = false;
  let escaped = false;
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === "\\") {
      escaped = true;
      continue;
    }
    if (char === '"') quoted = !quoted;
    if (char === ":" && !quoted) return index;
  }
  return -1;
}

function decodeICalendarText(value: string): string {
  let output = "";
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if (char !== "\\") {
      output += char;
      continue;
    }
    const next = value[index + 1];
    if (next === undefined) {
      output += "\\";
      continue;
    }
    index += 1;
    if (next === "n" || next === "N") output += "\n";
    else if (next === "," || next === ";" || next === "\\") output += next;
    else output += next;
  }
  return output;
}

function renderComponents(components: readonly CalendarComponent[]): string {
  return components
    .map((component, index) => {
      const lines = [`Calendar item ${index + 1} (${component.type})`];
      append(lines, "Summary", property(component, "SUMMARY"));
      append(lines, "Description", property(component, "DESCRIPTION"));
      append(lines, "Location", property(component, "LOCATION"));
      append(lines, "Starts", property(component, "DTSTART"));
      append(lines, "Ends", property(component, "DTEND"));
      append(lines, "Due", property(component, "DUE"));
      append(lines, "Status", property(component, "STATUS"));
      append(lines, "Organizer", property(component, "ORGANIZER"));
      const attendees = properties(component, "ATTENDEE");
      if (attendees.length > 0)
        lines.push(`Attendees: ${attendees.join(", ")}`);
      append(lines, "URL", property(component, "URL"));
      append(lines, "Categories", property(component, "CATEGORIES"));
      append(lines, "Recurrence", property(component, "RRULE"));
      append(lines, "Recurrence ID", property(component, "RECURRENCE-ID"));
      return lines.join("\n");
    })
    .join("\n\n");
}

function append(
  lines: string[],
  label: string,
  value: string | undefined,
): void {
  if (value !== undefined && value.trim().length > 0) {
    lines.push(`${label}: ${value}`);
  }
}

function property(
  component: CalendarComponent,
  name: string,
): string | undefined {
  return component.properties.find((candidate) => candidate.name === name)
    ?.value;
}

function properties(component: CalendarComponent, name: string): string[] {
  return component.properties
    .filter((candidate) => candidate.name === name)
    .map(({ value }) => value);
}

function mailAddress(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const normalized = value.replace(/^mailto:/iu, "").trim();
  return normalized.length === 0 || normalized.length > 320
    ? undefined
    : normalized;
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}

function parseCalendarTimestamp(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const normalized = value.trim();
  const utc = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/u.exec(
    normalized,
  );
  if (utc !== null) {
    const [, year, month, day, hour, minute, second] = utc;
    const instant = `${year}-${month}-${day}T${hour}:${minute}:${second}.000Z`;
    const parsed = new Date(instant);
    return Number.isNaN(parsed.valueOf()) ? undefined : parsed.toISOString();
  }
  const date = /^(\d{4})(\d{2})(\d{2})$/u.exec(normalized);
  if (date !== null) {
    const [, year, month, day] = date;
    const instant = `${year}-${month}-${day}T00:00:00.000Z`;
    const parsed = new Date(instant);
    return Number.isNaN(parsed.valueOf()) ? undefined : parsed.toISOString();
  }
  return undefined;
}
