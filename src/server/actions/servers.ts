"use server";

import { Prisma } from "@prisma/client";
import { revalidatePath } from "next/cache";

import { requireSession } from "@/lib/session";
import { parseSshAuthFromFormData } from "@/lib/validations/identity";
import { localServerHostSchema, localServerSchema, serverAccessSchema, serverSchema } from "@/lib/validations/server";
import { updateServerSsh } from "@/server/services/identity.service";
import { createAndOnboardServer, deleteServer, updateLocalServerHost, updateServerAccess } from "@/server/services/server.service";
import type { ActionResult } from "@/types/action-result";

function prismaTarget(error: Prisma.PrismaClientKnownRequestError): string {
  const target = error.meta?.target;
  if (Array.isArray(target)) {
    return target.join(" ");
  }
  return typeof target === "string" ? target : "";
}

function isDuplicateLocalServer(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002") {
    return false;
  }
  const target = `${prismaTarget(error)} ${error.message}`;
  return target.includes("server_one_local_docker");
}

function isDuplicateServerHostPort(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002") {
    return false;
  }
  const target = prismaTarget(error);
  return target.includes("host") && target.includes("port");
}

async function onboardNewServer(
  create: () => ReturnType<typeof createAndOnboardServer>,
): Promise<ActionResult<{ id: string }>> {
  try {
    const server = await create();
    revalidatePath("/");
    revalidatePath("/", "layout");
    revalidatePath("/peers");
    return { ok: true, data: { id: server.id } };
  } catch (error) {
    if (isDuplicateLocalServer(error)) {
      return { ok: false, error: "Локальный AmneziaWG уже добавлен" };
    }
    if (isDuplicateServerHostPort(error)) {
      return { ok: false, error: "Сервер с таким хостом и портом уже добавлен" };
    }
    return { ok: false, error: error instanceof Error ? error.message : "Не удалось подключить сервер" };
  }
}

export async function createServerAction(formData: FormData): Promise<ActionResult<{ id: string }>> {
  const session = await requireSession();
  if (formData.get("connection") === "LOCAL_DOCKER") {
    const parsed = localServerSchema.safeParse({
      name: formData.get("name"),
      host: formData.get("host"),
    });
    if (!parsed.success) {
      return { ok: false, error: parsed.error.issues[0]?.message ?? "Проверьте поля" };
    }
    return onboardNewServer(() => createAndOnboardServer({ kind: "local", server: parsed.data }, session.user.id));
  }

  const parsed = serverSchema.safeParse({
    name: formData.get("name"),
    host: formData.get("host"),
    port: formData.get("port"),
    accessViaAwg: formData.get("accessViaAwg"),
  });
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? "Проверьте поля" };
  }
  const ssh = parseSshAuthFromFormData(formData, "create");
  if (!ssh.success) {
    return { ok: false, error: ssh.error.issues[0]?.message ?? "Проверьте SSH-доступ" };
  }
  return onboardNewServer(() =>
    createAndOnboardServer({ kind: "ssh", server: parsed.data, ssh: ssh.data }, session.user.id),
  );
}

export async function updateServerAccessAction(id: string, formData: FormData): Promise<ActionResult> {
  const session = await requireSession();
  const parsed = serverAccessSchema.safeParse({
    host: formData.get("host"),
    port: formData.get("port"),
    accessViaAwg: formData.get("accessViaAwg"),
  });
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? "Проверьте адрес" };
  }
  try {
    await updateServerAccess(id, parsed.data, session.user.id);
    revalidatePath(`/servers/${id}`);
    revalidatePath("/");
    revalidatePath("/awg");
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "Не удалось сохранить доступ" };
  }
}

export async function updateLocalServerHostAction(id: string, formData: FormData): Promise<ActionResult> {
  const session = await requireSession();
  const parsed = localServerHostSchema.safeParse({
    host: formData.get("host"),
  });
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? "Проверьте адрес" };
  }
  try {
    await updateLocalServerHost(id, parsed.data.host, session.user.id);
    revalidatePath(`/servers/${id}`);
    revalidatePath("/");
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "Не удалось сохранить адрес" };
  }
}

export async function updateServerSshAction(id: string, formData: FormData): Promise<ActionResult> {
  const session = await requireSession();
  const ssh = parseSshAuthFromFormData(formData, "update");
  if (!ssh.success) {
    return { ok: false, error: ssh.error.issues[0]?.message ?? "Проверьте SSH-доступ" };
  }
  try {
    await updateServerSsh(id, ssh.data, session.user.id);
    revalidatePath(`/servers/${id}`);
    revalidatePath("/");
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "Не удалось сохранить доступ" };
  }
}

export async function deleteServerAction(id: string): Promise<ActionResult<{ name: string }>> {
  const session = await requireSession();
  try {
    const result = await deleteServer(id, session.user.id);
    revalidatePath("/");
    revalidatePath("/", "layout");
    revalidatePath(`/servers/${id}`);
    revalidatePath("/peers");
    return { ok: true, data: { name: result.name } };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "Не удалось удалить" };
  }
}
