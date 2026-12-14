"use client";

import { useState } from "react";

import { ServerAccessForm } from "@/components/servers/server-access-form";
import { ServerIdentityForm } from "@/components/servers/server-identity-form";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";

export function ServerSettingsDialog({
  serverId,
  connection,
  username,
  authMethod,
  host,
  port,
  accessViaAwg,
}: {
  serverId: string;
  connection: "SSH" | "LOCAL_DOCKER";
  username?: string | null;
  authMethod?: string | null;
  host: string;
  port: number;
  accessViaAwg: boolean;
}) {
  const [open, setOpen] = useState(false);
  const local = connection === "LOCAL_DOCKER";

  return (
    <>
      <Button type="button" variant="outline" onClick={() => setOpen(true)}>
        Настройки
      </Button>
      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        title="Настройки сервера"
        description={
          local
            ? "Публичный адрес используется для ping и проверки блокировки ТСПУ."
            : `SSH ${username ?? ""}. Адрес и маршрут проверяются до сохранения.`
        }
      >
        <div className="space-y-6">
          <ServerAccessForm
            key={`${open}-${host}-${port}-${accessViaAwg}-${local}`}
            serverId={serverId}
            host={host}
            port={port}
            accessViaAwg={accessViaAwg}
            local={local}
            onSaved={() => setOpen(false)}
          />
          {!local && username && authMethod ? (
            <ServerIdentityForm
              key={`${open}-${username}-${authMethod}`}
              serverId={serverId}
              username={username}
              authMethod={authMethod}
              onSaved={() => setOpen(false)}
            />
          ) : null}
        </div>
      </Dialog>
    </>
  );
}
