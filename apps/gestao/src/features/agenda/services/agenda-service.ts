import { after } from "next/server";
import type { CalendarEventStatus } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { sendOwnerEmail } from "@/features/notifications/services/owner-email";
import { logEvent } from "@/features/system-logs/services/system-log";
import { EVENT_KINDS, addDays, addMonths, atMinutes, atTime, dayKey, isDayKey, isEventKind, isMonthKey, isTime, longDayLabel, minutesToTime, startOfToday, timeOf, todayKey, weekdayOf, WEEKDAYS, type EventKind } from "@/features/agenda/types/agenda";

/**
 * Regras da agenda, usadas pela tela e pela IA: disponibilidade, horários livres, criar e cancelar eventos e marcar
 * reunião pelo atendimento (com o contato e o resumo da conversa).
 */

const SETTINGS_ID = "default";
const HOUR = 60 * 60 * 1000;
const MAX_EVENT_MINUTES = 24 * 60;

export type AgendaSettingsView = Awaited<ReturnType<typeof getAgendaSettings>>;

/** Disponibilidade (com os padrões quando ainda não foi configurada). */
export async function getAgendaSettings() {
  const saved = await prisma.agendaSettings.findUnique({ where: { id: SETTINGS_ID } });
  return saved ?? { id: SETTINGS_ID, workDays: [1, 2, 3, 4, 5], dayStart: 540, dayEnd: 1080, breakStart: 720 as number | null, breakEnd: 780 as number | null, meetingMinutes: 30, bufferMinutes: 15, minNoticeHours: 12, maxDaysAhead: 21, meetingFormat: null as string | null, aiBooking: true, updatedAt: new Date(0) };
}

export type AgendaSettingsInput = { workDays: number[]; dayStart: number; dayEnd: number; breakStart: number | null; breakEnd: number | null; meetingMinutes: number; bufferMinutes: number; minNoticeHours: number; maxDaysAhead: number; meetingFormat: string; aiBooking: boolean };

export async function saveAgendaSettings(input: AgendaSettingsInput) {
  const workDays = [...new Set(input.workDays.filter((day) => Number.isInteger(day) && day >= 0 && day <= 6))].sort();
  if (!workDays.length) return { ok: false as const, error: "Escolha ao menos um dia de atendimento." };
  if (!(input.dayStart >= 0 && input.dayEnd <= 24 * 60 && input.dayStart < input.dayEnd)) return { ok: false as const, error: "O horário de início precisa ser antes do fim." };
  const hasBreak = input.breakStart !== null && input.breakEnd !== null;
  if ((input.breakStart === null) !== (input.breakEnd === null)) return { ok: false as const, error: "Informe o início e o fim da pausa, ou deixe os dois em branco." };
  if (hasBreak && !(input.breakStart! >= input.dayStart && input.breakEnd! <= input.dayEnd && input.breakStart! < input.breakEnd!)) return { ok: false as const, error: "A pausa precisa ficar dentro do horário de atendimento." };
  if (![15, 20, 30, 45, 60, 90, 120].includes(input.meetingMinutes)) return { ok: false as const, error: "Duração da reunião inválida." };
  if (!(input.bufferMinutes >= 0 && input.bufferMinutes <= 120)) return { ok: false as const, error: "Intervalo entre reuniões inválido." };
  if (!(input.minNoticeHours >= 0 && input.minNoticeHours <= 24 * 14)) return { ok: false as const, error: "Antecedência mínima inválida." };
  if (!(input.maxDaysAhead >= 1 && input.maxDaysAhead <= 120)) return { ok: false as const, error: "Limite de dias à frente inválido." };
  const data = { workDays, dayStart: input.dayStart, dayEnd: input.dayEnd, breakStart: hasBreak ? input.breakStart : null, breakEnd: hasBreak ? input.breakEnd : null, meetingMinutes: input.meetingMinutes, bufferMinutes: input.bufferMinutes, minNoticeHours: input.minNoticeHours, maxDaysAhead: input.maxDaysAhead, meetingFormat: input.meetingFormat.trim().slice(0, 300) || null, aiBooking: input.aiBooking };
  await prisma.agendaSettings.upsert({ where: { id: SETTINGS_ID }, create: { id: SETTINGS_ID, ...data }, update: data });
  return { ok: true as const };
}

/** Eventos ativos que ocupam algum momento entre `from` e `to`. */
async function busyBetween(from: Date, to: Date, ignoreId?: string) {
  return prisma.calendarEvent.findMany({ where: { status: "SCHEDULED", startsAt: { lt: to }, endsAt: { gt: from }, ...(ignoreId ? { id: { not: ignoreId } } : {}) }, orderBy: [{ startsAt: "asc" }, { id: "asc" }], take: 500, select: { id: true, title: true, startsAt: true, endsAt: true } });
}

export type FreeDay = { data: string; dia: string; horarios: string[] };

/**
 * Horários livres para reunião: dentro dos dias e horários de atendimento, fora da pausa, sem conflito com a agenda
 * (respeitando o intervalo entre reuniões), depois da antecedência mínima e até o limite de dias à frente.
 */
export async function findFreeSlots({ fromDay, days = 4, perDay = 8, now = new Date() }: { fromDay?: string; days?: number; perDay?: number; now?: Date } = {}): Promise<FreeDay[]> {
  const settings = await getAgendaSettings();
  const earliest = new Date(now.getTime() + settings.minNoticeHours * HOUR);
  const today = dayKey(now);
  const lastDay = addDays(today, settings.maxDaysAhead);
  let day = fromDay && isDayKey(fromDay) && fromDay > today ? fromDay : today;
  if (day > lastDay) return [];
  const busy = await busyBetween(atMinutes(day, 0), atMinutes(addDays(lastDay, 1), 0));
  const buffer = settings.bufferMinutes * 60_000;
  const step = Math.min(settings.meetingMinutes, 30);
  const result: FreeDay[] = [];
  for (; day <= lastDay && result.length < days; day = addDays(day, 1)) {
    const weekday = weekdayOf(day);
    if (!settings.workDays.includes(weekday)) continue;
    const slots: string[] = [];
    for (let minute = settings.dayStart; minute + settings.meetingMinutes <= settings.dayEnd && slots.length < perDay; minute += step) {
      const end = minute + settings.meetingMinutes;
      if (settings.breakStart !== null && settings.breakEnd !== null && minute < settings.breakEnd && end > settings.breakStart) continue;
      const start = atMinutes(day, minute);
      if (start < earliest) continue;
      const finish = atMinutes(day, end);
      if (busy.some((event) => event.startsAt.getTime() < finish.getTime() + buffer && event.endsAt.getTime() > start.getTime() - buffer)) continue;
      slots.push(minutesToTime(minute));
    }
    if (slots.length) result.push({ data: day, dia: `${WEEKDAYS[weekday]}, ${day.slice(8, 10)}/${day.slice(5, 7)}`, horarios: slots });
  }
  return result;
}

/** O horário ainda está livre para reunião? (Confere de novo na hora de marcar.) */
async function slotIsFree(day: string, time: string) {
  const free = await findFreeSlots({ fromDay: day, days: 1, perDay: 200 });
  return free[0]?.data === day && free[0].horarios.includes(time);
}

export type NewEvent = { title: string; kind?: string; day: string; start: string; end?: string | null; durationMinutes?: number | null; description?: string | null; location?: string | null; clientId?: string | null; contactName?: string | null; contactPhone?: string | null; contactEmail?: string | null; conversationId?: string | null; source?: string; createdBy?: string | null };

/** Cria um evento. Conflitos com outros eventos não impedem (é a sua agenda): voltam como aviso. */
export async function createCalendarEvent(input: NewEvent) {
  const title = input.title.trim().slice(0, 160);
  if (!title) return { ok: false as const, error: "Dê um título ao evento." };
  if (!isDayKey(input.day) || !isTime(input.start)) return { ok: false as const, error: "Informe a data (AAAA-MM-DD) e o horário de início (HH:MM)." };
  const kind: EventKind = input.kind && isEventKind(input.kind) ? input.kind : "MEETING";
  const startsAt = atTime(input.day, input.start);
  const endsAt = input.end && isTime(input.end) ? atTime(input.day, input.end) : new Date(startsAt.getTime() + Math.min(Math.max(input.durationMinutes ?? 30, 5), MAX_EVENT_MINUTES) * 60_000);
  if (endsAt <= startsAt) return { ok: false as const, error: "O fim precisa ser depois do início." };
  if (input.clientId && !(await prisma.client.findUnique({ where: { id: input.clientId }, select: { id: true } }))) return { ok: false as const, error: "Cliente não encontrado." };
  const conflicts = await busyBetween(startsAt, endsAt);
  const event = await prisma.calendarEvent.create({
    data: { title, kind, startsAt, endsAt, description: input.description?.trim().slice(0, 4_000) || null, location: input.location?.trim().slice(0, 300) || null, clientId: input.clientId || null, contactName: input.contactName?.trim().slice(0, 120) || null, contactPhone: input.contactPhone?.trim().slice(0, 30) || null, contactEmail: input.contactEmail?.trim().slice(0, 254) || null, conversationId: input.conversationId || null, source: input.source ?? "gestao", createdBy: input.createdBy?.slice(0, 120) || null },
    select: { id: true, startsAt: true, endsAt: true },
  });
  return { ok: true as const, event, conflicts: conflicts.map((item) => ({ id: item.id, titulo: item.title, inicio: timeOf(item.startsAt), fim: timeOf(item.endsAt) })) };
}

export async function setEventStatus(id: string, status: CalendarEventStatus) {
  const result = await prisma.calendarEvent.updateMany({ where: { id: id.slice(0, 50) }, data: { status } });
  return result.count > 0;
}

const DAY = 24 * HOUR;

/**
 * Remarca o evento para outro dia, no mesmo horário (as setas da semana). Guarda o início original na primeira
 * remarcação e conta quantas vezes foi remarcado. Só eventos marcados; conflitos voltam como aviso.
 */
export async function shiftCalendarEvent(id: string, days: number, maxDays = 60) {
  if (!Number.isInteger(days) || days === 0 || Math.abs(days) > maxDays) return { ok: false as const, error: "Remarcação inválida." };
  const event = await prisma.calendarEvent.findUnique({ where: { id: id.slice(0, 50) }, select: { id: true, status: true, startsAt: true, endsAt: true, rescheduledFrom: true, contactName: true, contactPhone: true, contactEmail: true, source: true } });
  if (!event) return { ok: false as const, error: "Evento não encontrado." };
  if (event.status !== "SCHEDULED") return { ok: false as const, error: "Só eventos marcados podem ser remarcados. Reabra o evento antes." };
  const startsAt = new Date(event.startsAt.getTime() + days * DAY);
  const endsAt = new Date(event.endsAt.getTime() + days * DAY);
  // De volta ao dia original: deixa de contar como remarcado.
  const original = event.rescheduledFrom && event.rescheduledFrom.getTime() === startsAt.getTime();
  await prisma.calendarEvent.update({ where: { id: event.id }, data: original ? { startsAt, endsAt, rescheduledFrom: null, rescheduledCount: 0 } : { startsAt, endsAt, rescheduledFrom: event.rescheduledFrom ?? event.startsAt, rescheduledCount: { increment: 1 } } });
  const conflicts = await busyBetween(startsAt, endsAt, event.id);
  return { ok: true as const, day: dayKey(startsAt), conflicts: conflicts.length, hasContact: Boolean(event.contactPhone || event.contactEmail) };
}

/** Remarca para um dia (hoje ou adiante), no mesmo horário: o caminho dos esquecidos, que podem estar longe no passado. */
export async function rescheduleCalendarEvent(id: string, day: string) {
  if (!isDayKey(day) || day < todayKey()) return { ok: false as const, error: "Escolha hoje ou uma data futura." };
  const event = await prisma.calendarEvent.findUnique({ where: { id: id.slice(0, 50) }, select: { startsAt: true } });
  if (!event) return { ok: false as const, error: "Evento não encontrado." };
  const noon = (key: string) => new Date(`${key}T12:00:00-03:00`).getTime();
  const days = Math.round((noon(day) - noon(dayKey(event.startsAt))) / DAY);
  return shiftCalendarEvent(id, days, 3_660);
}

/** Marca como concluídos os esquecidos (de um mês, ou todos). */
export async function concludeForgottenEvents(month?: string | null) {
  const range = month && isMonthKey(month) ? { startsAt: { gte: atMinutes(`${month}-01`, 0), lt: atMinutes(`${addMonths(month, 1)}-01`, 0) } } : {};
  const result = await prisma.calendarEvent.updateMany({ where: { status: "SCHEDULED", endsAt: { lt: startOfToday() }, ...range }, data: { status: "DONE" } });
  return result.count;
}

export async function deleteCalendarEvent(id: string) {
  const result = await prisma.calendarEvent.deleteMany({ where: { id: id.slice(0, 50) } });
  return result.count > 0;
}

export async function updateCalendarEvent(id: string, input: NewEvent) {
  const current = await prisma.calendarEvent.findUnique({ where: { id: id.slice(0, 50) }, select: { id: true } });
  if (!current) return { ok: false as const, error: "Evento não encontrado." };
  const title = input.title.trim().slice(0, 160);
  if (!title) return { ok: false as const, error: "Dê um título ao evento." };
  if (!isDayKey(input.day) || !isTime(input.start) || !input.end || !isTime(input.end)) return { ok: false as const, error: "Informe a data e os horários de início e fim." };
  const startsAt = atTime(input.day, input.start);
  const endsAt = atTime(input.day, input.end);
  if (endsAt <= startsAt) return { ok: false as const, error: "O fim precisa ser depois do início." };
  await prisma.calendarEvent.update({ where: { id: current.id }, data: { title, kind: input.kind && isEventKind(input.kind) ? input.kind : "MEETING", startsAt, endsAt, description: input.description?.trim().slice(0, 4_000) || null, location: input.location?.trim().slice(0, 300) || null, clientId: input.clientId || null } });
  return { ok: true as const };
}

/** Conclui eventos marcados (um ou vários, inclusive esquecidos). Concluídos e cancelados ficam como estão. */
export async function concludeCalendarEvents(ids: string[]) {
  const wanted = [...new Set(ids)].slice(0, 30);
  const events = await prisma.calendarEvent.findMany({ where: { id: { in: wanted } }, orderBy: [{ startsAt: "asc" }, { id: "asc" }], select: { id: true, title: true, startsAt: true, status: true } });
  const ready = events.filter((event) => event.status === "SCHEDULED");
  if (ready.length) await prisma.calendarEvent.updateMany({ where: { id: { in: ready.map((event) => event.id) }, status: "SCHEDULED" }, data: { status: "DONE" } });
  return { done: ready, skipped: events.filter((event) => event.status !== "SCHEDULED"), missing: wanted.filter((id) => !events.some((event) => event.id === id)) };
}

export type EventChanges = { title?: string; kind?: string; day?: string; start?: string; end?: string; description?: string | null; location?: string | null; clientId?: string | null; reopen?: boolean };

/**
 * Edição parcial (pela IA): só o que veio muda. Nova data ou novo início mantêm a duração (a menos que venha o fim) e
 * contam como remarcação, como as setas da semana; voltar ao horário original zera a contagem. Concluído ou cancelado
 * só muda de horário se for reaberto junto. Conflitos não impedem: voltam como aviso.
 */
export async function editCalendarEvent(id: string, changes: EventChanges) {
  const event = await prisma.calendarEvent.findUnique({ where: { id: id.slice(0, 50) }, select: { id: true, status: true, startsAt: true, endsAt: true, rescheduledFrom: true, contactName: true, contactPhone: true, contactEmail: true } });
  if (!event) return { ok: false as const, error: "Evento não encontrado." };
  const title = changes.title?.trim().slice(0, 160);
  if (changes.title !== undefined && !title) return { ok: false as const, error: "Dê um título ao evento." };
  if (changes.kind !== undefined && !isEventKind(changes.kind)) return { ok: false as const, error: "Tipo de evento inválido." };
  const day = changes.day ?? dayKey(event.startsAt);
  const start = changes.start ?? timeOf(event.startsAt);
  if (!isDayKey(day) || !isTime(start) || (changes.end !== undefined && !isTime(changes.end))) return { ok: false as const, error: "Use a data AAAA-MM-DD e os horários HH:MM." };
  const startsAt = atTime(day, start);
  const endsAt = changes.end ? atTime(day, changes.end) : new Date(startsAt.getTime() + (event.endsAt.getTime() - event.startsAt.getTime()));
  if (endsAt <= startsAt) return { ok: false as const, error: "O fim precisa ser depois do início." };
  if (endsAt.getTime() - startsAt.getTime() > MAX_EVENT_MINUTES * 60_000) return { ok: false as const, error: "Um evento dura no máximo 24 horas." };
  const moved = startsAt.getTime() !== event.startsAt.getTime();
  const status = changes.reopen ? "SCHEDULED" : event.status;
  if (moved && status !== "SCHEDULED") return { ok: false as const, error: `O evento está ${event.status === "DONE" ? "concluído" : "cancelado"}. Para mudar o horário, reabra o evento junto.` };
  if (changes.clientId && !(await prisma.client.findUnique({ where: { id: changes.clientId }, select: { id: true } }))) return { ok: false as const, error: "Cliente não encontrado." };
  const reschedule = !moved ? {} : event.rescheduledFrom?.getTime() === startsAt.getTime() ? { rescheduledFrom: null, rescheduledCount: 0 } : { rescheduledFrom: event.rescheduledFrom ?? event.startsAt, rescheduledCount: { increment: 1 } };
  await prisma.calendarEvent.update({
    where: { id: event.id },
    data: {
      ...(title ? { title } : {}),
      ...(changes.kind ? { kind: changes.kind } : {}),
      startsAt, endsAt, status, ...reschedule,
      ...(changes.description !== undefined ? { description: changes.description?.trim().slice(0, 4_000) || null } : {}),
      ...(changes.location !== undefined ? { location: changes.location?.trim().slice(0, 300) || null } : {}),
      ...(changes.clientId !== undefined ? { clientId: changes.clientId || null } : {}),
    },
  });
  const conflicts = status === "SCHEDULED" && (moved || changes.end !== undefined || changes.reopen) ? await busyBetween(startsAt, endsAt, event.id) : [];
  return {
    ok: true as const,
    moved: moved ? { from: event.startsAt, to: startsAt } : null,
    day: dayKey(startsAt), start: timeOf(startsAt), end: timeOf(endsAt),
    reopened: Boolean(changes.reopen && event.status !== "SCHEDULED"),
    conflicts: conflicts.map((item) => ({ id: item.id, titulo: item.title, inicio: timeOf(item.startsAt), fim: timeOf(item.endsAt) })),
    contact: event.contactPhone || event.contactEmail ? { name: event.contactName, phone: event.contactPhone, email: event.contactEmail } : null,
  };
}

export type ContactInput = { name?: string | null; email?: string | null };

/**
 * Nome e e-mail informados na conversa (no WhatsApp a IA só tem o número). Só preenche o que ainda falta: o que o
 * visitante informou no formulário do site não é trocado.
 */
export async function fillConversationContact(conversationId: string, contact: ContactInput) {
  const name = contact.name?.replace(/\s+/g, " ").trim().slice(0, 120) || null;
  const email = contact.email?.trim().toLowerCase().slice(0, 254) || null;
  if (!name && !email) return;
  const current = await prisma.aiConversation.findUnique({ where: { id: conversationId }, select: { contactName: true, contactEmail: true } });
  if (!current) return;
  const data = { ...(name && !current.contactName ? { contactName: name } : {}), ...(email && !current.contactEmail && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) ? { contactEmail: email } : {}) };
  if (Object.keys(data).length) await prisma.aiConversation.update({ where: { id: conversationId }, data });
}

/** Resumo do atendimento na conversa (objetivo do cliente, serviços de interesse, próximo passo). */
export async function saveConversationSummary(conversationId: string, summary: string, contact: ContactInput = {}) {
  await fillConversationContact(conversationId, contact);
  const text = summary.trim().slice(0, 2_000);
  if (!text) return false;
  await prisma.aiConversation.update({ where: { id: conversationId }, data: { summary: text, summaryUpdatedAt: new Date() } });
  return true;
}

/** Contato da conversa de atendimento: o informado no site, o número do WhatsApp ou o cliente do portal. */
async function conversationContact(conversationId: string) {
  const conversation = await prisma.aiConversation.findUnique({ where: { id: conversationId }, select: { channel: true, externalKey: true, contactName: true, contactPhone: true, contactEmail: true, clientId: true, client: { select: { name: true, email: true, phone: true } } } });
  if (!conversation) return null;
  if (conversation.channel === "PORTAL" && conversation.client) return { clientId: conversation.clientId, name: conversation.client.name, phone: conversation.client.phone, email: conversation.client.email, channel: "Área do cliente" };
  if (conversation.channel === "WHATSAPP") return { clientId: null, name: conversation.contactName, phone: conversation.externalKey, email: conversation.contactEmail, channel: "WhatsApp" };
  return { clientId: null, name: conversation.contactName, phone: conversation.contactPhone, email: conversation.contactEmail, channel: "Site" };
}

/**
 * Reunião marcada pela IA do atendimento: só em horário livre, uma por conversa, com o contato e o resumo. Você
 * recebe um e-mail com tudo.
 */
export async function bookAttendanceMeeting({ conversationId, day, time, summary, subject, contact = {} }: { conversationId: string; day: string; time: string; summary: string; subject?: string | null; contact?: ContactInput }) {
  const settings = await getAgendaSettings();
  if (!settings.aiBooking) return { ok: false as const, error: "O agendamento pela assistente está desligado. Oriente a pessoa a falar com Vinicius pelo WhatsApp." };
  if (!isDayKey(day) || !isTime(time)) return { ok: false as const, error: "Use a data AAAA-MM-DD e o horário HH:MM de um dos horários livres." };
  const existing = await prisma.calendarEvent.findFirst({ where: { conversationId, status: "SCHEDULED", startsAt: { gt: new Date() } }, select: { startsAt: true } });
  if (existing) return { ok: false as const, error: `Já há uma reunião marcada nesta conversa (${longDayLabel(dayKey(existing.startsAt))}, ${timeOf(existing.startsAt)}). Para mudar, cancele a atual antes.` };
  if (!(await slotIsFree(day, time))) return { ok: false as const, error: "Este horário não está mais livre. Consulte os horários livres de novo e ofereça outras opções." };
  await fillConversationContact(conversationId, contact);
  const person = await conversationContact(conversationId);
  if (!person) return { ok: false as const, error: "Conversa não encontrada." };
  if (!person.name) return { ok: false as const, error: "Antes de marcar, pergunte o nome da pessoa (e o e-mail, se ela quiser) e envie em nome e email." };
  const who = person.name ?? "contato do atendimento";
  await saveConversationSummary(conversationId, summary);
  const created = await createCalendarEvent({ title: `Reunião · ${who}`.slice(0, 160), kind: "MEETING", day, start: time, durationMinutes: settings.meetingMinutes, description: [subject?.trim() ? `Assunto: ${subject.trim()}` : null, `Resumo do atendimento (${person.channel}):\n${summary.trim()}`].filter(Boolean).join("\n\n"), location: settings.meetingFormat, clientId: person.clientId, contactName: person.name, contactPhone: person.phone, contactEmail: person.email, conversationId, source: "ia-atendimento", createdBy: "ia" });
  if (!created.ok) return created;
  const when = `${longDayLabel(day)}, às ${time}`;
  const notify = async () => {
    try {
      await logEvent({ source: "sistema", event: "agenda.meeting.booked", message: `Reunião marcada pelo atendimento com ${who}: ${when}.` });
      await sendOwnerEmail({ kind: "attendance", footer: "Agenda", subject: `Reunião marcada: ${who} · ${day.slice(8, 10)}/${day.slice(5, 7)} às ${time}`, title: "A assistente marcou uma reunião com um cliente.", lines: [`Quando: ${when} (${settings.meetingMinutes} min)`, `Contato: ${who}`, person.phone ? `Telefone: +${person.phone.replace(/\D/g, "")}` : "", person.email ? `E-mail: ${person.email}` : "", `Origem: ${person.channel}`, subject ? `Assunto: ${subject}` : "", `Resumo: ${summary.trim()}`].filter(Boolean), path: `/agenda?evento=${created.event.id}` });
    } catch { /* o aviso não pode desfazer a reunião */ }
  };
  try { after(notify); } catch { void notify(); }
  return { ok: true as const, eventId: created.event.id, when, minutes: settings.meetingMinutes, format: settings.meetingFormat };
}

/** Cancela a reunião futura marcada nesta conversa (a pessoa desistiu ou quer outro horário). */
export async function cancelAttendanceMeeting(conversationId: string) {
  const event = await prisma.calendarEvent.findFirst({ where: { conversationId, status: "SCHEDULED", startsAt: { gt: new Date() } }, select: { id: true, title: true, startsAt: true } });
  if (!event) return { ok: false as const, error: "Não há reunião futura marcada nesta conversa." };
  await prisma.calendarEvent.update({ where: { id: event.id }, data: { status: "CANCELLED" } });
  const when = `${longDayLabel(dayKey(event.startsAt))}, às ${timeOf(event.startsAt)}`;
  const notify = async () => {
    try { await sendOwnerEmail({ kind: "attendance", footer: "Agenda", subject: `Reunião cancelada: ${event.title}`, title: "Uma reunião marcada pelo atendimento foi cancelada.", lines: [`Era: ${when}`, "A pessoa pediu o cancelamento na conversa com a assistente."], path: `/agenda?evento=${event.id}` }); } catch { /* sem aviso */ }
  };
  try { after(notify); } catch { void notify(); }
  return { ok: true as const, when };
}

export const eventKindLabel = (kind: string) => EVENT_KINDS[kind as EventKind] ?? "Evento";
export { todayKey };
