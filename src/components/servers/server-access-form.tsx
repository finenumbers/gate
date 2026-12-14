"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { updateLocalServerHostAction, updateServerAccessAction } from "@/server/actions/servers";

export function ServerAccessForm({
  serverId,
  host,
  port,
  accessViaAwg,
  local = false,
  onSaved,
}: {
  serverId: string;
  host: string;
  port: number;
  accessViaAwg: boolean;
  local?: boolean;
  onSaved?: () => void;
}) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [viaAwg, setViaAwg] = useState(accessViaAwg);

  async function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setLoading(true);
    setError(null);
    const formData = new FormData(event.currentTarget);
    try {
      const result = local
        ? await updateLocalServerHostAction(serverId, formData)
        : await updateServerAccessAction(serverId, formData);
      if (!result.ok) {
        setError(result.error);
        return;
      }
      router.refresh();
      onSaved?.();
    } catch {
      setError("Не удалось сохранить адрес");
    } finally {
      setLoading(false);
    }
  }

  return (
    <form onSubmit={onSubmit} className="space-y-3">
      <div className={local ? "space-y-2" : "grid grid-cols-3 gap-3"}>
        <div className={local ? "space-y-2" : "col-span-2 space-y-2"}>
          <Label htmlFor="access-host">{local ? "Публичный адрес" : "Хост"}</Label>
          <Input id="access-host" name="host" defaultValue={host} required />
        </div>
        {local ? null : (
          <div className="space-y-2">
            <Label htmlFor="access-port">SSH-порт</Label>
            <Input id="access-port" name="port" type="number" defaultValue={port} required />
          </div>
        )}
      </div>
      {local ? null : (
        <fieldset className="space-y-2">
          <legend className="text-sm font-medium">Маршрут</legend>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="radio"
              name="accessViaAwg"
              value="0"
              checked={!viaAwg}
              onChange={() => setViaAwg(false)}
            />
            Напрямую
          </label>
          <label className="flex items-center gap-2 text-sm">
            <input type="radio" name="accessViaAwg" value="1" checked={viaAwg} onChange={() => setViaAwg(true)} />
            Через AmneziaWG
          </label>
        </fieldset>
      )}
      {error && <p className="text-sm text-destructive">{error}</p>}
      <Button type="submit" disabled={loading}>
        {loading ? (local ? "Сохранение…" : "Проверка маршрута…") : "Сохранить адрес"}
      </Button>
    </form>
  );
}
