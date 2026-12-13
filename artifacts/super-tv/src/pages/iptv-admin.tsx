import { useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiBase } from '@/lib/api';
import { getToken } from '@/lib/auth';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { useToast } from '@/hooks/use-toast';

type Channel = { id: number; name: string; category: string | null; logo: string | null };
type Account = { id: number; username: string; channelIds: number[]; importedCount?: number; enabled: boolean; expiresAt: string | null };
type SharedM3u = { filename: string; count: number; updatedAt: string };
type Unit = 'days' | 'months' | 'years';
const units = { days: 'Días', months: 'Meses', years: 'Años' };
const xtreamBase = 'https://167-233-103-143.sslip.io';

function DurationFields({ amount, unit, setAmount, setUnit }: {
  amount: string; unit: Unit; setAmount: (value: string) => void; setUnit: (value: Unit) => void;
}) {
  return <div className="flex gap-2">
    <Input aria-label="Cantidad de tiempo" type="number" min={1} max={36500} step={1} value={amount}
      onChange={event => setAmount(event.target.value)} required />
    <select aria-label="Unidad de tiempo" className="rounded-md border border-input bg-background px-2 text-sm"
      value={unit} onChange={event => setUnit(event.target.value as Unit)}>
      {(Object.entries(units) as [Unit, string][]).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
    </select>
  </div>;
}
const usersKey = ['admin', 'iptv', 'users'];

async function request(path: string, options: RequestInit = {}) {
  const response = await fetch(`${apiBase}/api/iptv/admin${path}`, {
    ...options,
    headers: { Authorization: `Bearer ${getToken('admin') || ''}`, 'Content-Type': 'application/json' },
  });
  if (!response.ok) {
    const detail = await response.json().catch(() => null);
    throw new Error(detail?.error || `La solicitud falló (HTTP ${response.status}).`);
  }
  return response;
}

const accessTypes = {
  catalog: { title: 'Canales de SuperTV', description: 'Elige los canales del panel.' },
  file: { title: 'Archivo M3U', description: 'Usa la lista M3U compartida.' },
  merge: { title: 'Unir IPTV', description: 'Tu archivo M3U + tu proveedor.' },
} as const;
type AccessType = keyof typeof accessTypes;

export function IptvAdmin() {
  const { toast } = useToast();
  const client = useQueryClient();
  const [screen, setScreen] = useState<'users' | 'choose' | AccessType>('users');
  const fileMode = screen === 'file';
  const mergeMode = screen === 'merge';
  const [providerServer, setProviderServer] = useState('');
  const [providerUsername, setProviderUsername] = useState('');
  const [providerPassword, setProviderPassword] = useState('');
  const [playlistFile, setPlaylistFile] = useState<File | null>(null);
  const [fileInputVersion, setFileInputVersion] = useState(0);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState<Set<number> | null>(null);
  const [copyValue, setCopyValue] = useState('');
  const [accessUrl, setAccessUrl] = useState('');
  const [xtream, setXtream] = useState<{ username: string; password: string; server: string } | null>(null);
  const [amount, setAmount] = useState('30');
  const [unit, setUnit] = useState<Unit>('days');
  const [deleteTarget, setDeleteTarget] = useState<Account | null>(null);
  const [editing, setEditing] = useState<number | null>(null);
  const [newPassword, setNewPassword] = useState('');
  const [renewAmount, setRenewAmount] = useState('30');
  const [renewUnit, setRenewUnit] = useState<Unit>('days');
  const users = useQuery({ queryKey: usersKey, queryFn: async () => (await (await request('/users')).json()) as Account[] });
  const channels = useQuery({ queryKey: ['admin', 'iptv', 'channels'], queryFn: async () => (await (await request('/channels')).json()) as Channel[] });
  const available = channels.data ?? [];
  const assigned = available.filter(channel => selected === null || selected.has(channel.id));
  const allAssigned = available.length > 0 && assigned.length === available.length;
  const showError = (error: Error) => toast({ variant: 'destructive', title: error.message });

  const sharedKey = ['admin', 'iptv', 'shared-m3u'];
  const shared = useQuery({
    queryKey: sharedKey, enabled: fileMode,
    queryFn: async () => (await (await request('/shared-m3u')).json()) as SharedM3u | null,
  });
  const savePlaylist = useMutation({
    mutationFn: async (file: File) => {
      if (file.size > 1536 * 1024) throw new Error('Selecciona un archivo M3U de hasta 1,5 MB.');
      const body = JSON.stringify({ filename: file.name, m3uText: await file.text() });
      if (new Blob([body]).size >= 2 * 1024 * 1024) throw new Error('El archivo M3U supera el tamaño permitido.');
      return (await (await request('/shared-m3u', { method: 'PUT', body })).json()) as SharedM3u;
    },
    onSuccess: saved => {
      client.setQueryData(sharedKey, saved);
      void client.invalidateQueries({ queryKey: usersKey });
      setPlaylistFile(null);
      setFileInputVersion(version => version + 1);
      toast({ title: 'Lista M3U compartida guardada' });
    },
    onError: showError,
  });

  const create = useMutation({
    mutationFn: async () => {
      const duration = { amount: Number(amount), unit };
      if (mergeMode && (!playlistFile || playlistFile.size > 1536 * 1024)) {
        throw new Error('Selecciona tu archivo M3U de hasta 1,5 MB.');
      }
      const body = JSON.stringify(mergeMode ? { duration, username, password, providerServer, providerUsername,
        providerPassword, m3uText: await playlistFile!.text() } : fileMode ? { duration }
        : { username, password, channelIds: assigned.map(channel => channel.id), duration });
      const response = await request(mergeMode ? '/merge' : fileMode ? '/from-m3u' : '/users', { method: 'POST', body });
      const account: Account & { accessUrl: string; password?: string; serverUrl?: string } = await response.json();
      return { url: account.accessUrl, username: account.username, password: account.password ?? password,
        server: account.serverUrl ?? xtreamBase };
    },
    onSuccess: account => {
      setAccessUrl(account.url);
      setXtream({ username: account.username, password: account.password, server: account.server });
      setProviderPassword('');
      setAmount('30');
      setUnit('days');
      setUsername('');
      setPassword('');
      setSelected(null);
      void client.invalidateQueries({ queryKey: usersKey });
      toast({ title: 'Usuario IPTV creado' });
    },
    onError: showError,
  });
  const changeState = useMutation({
    mutationFn: (account: Account) => request(`/users/${account.id}`, {
      method: 'PATCH', body: JSON.stringify({ enabled: !account.enabled }),
    }),
    onSuccess: () => void client.invalidateQueries({ queryKey: usersKey }),
    onError: showError,
  });

  const deleteAccount = useMutation({
    mutationFn: (account: Account) => request(`/users/${account.id}`, { method: 'DELETE' }),
    onSuccess: (_response, account) => {
      setDeleteTarget(null);
      setEditing(current => current === account.id ? null : current);
      setCopyValue('');
      if (xtream?.username === account.username) {
        setAccessUrl('');
        setXtream(null);
      }
      client.setQueryData<Account[]>(usersKey, current => current?.filter(user => user.id !== account.id));
      void client.invalidateQueries({ queryKey: usersKey });
      toast({ title: 'Acceso IPTV eliminado' });
    },
    onError: showError,
  });

  const updateAccount = useMutation({
    mutationFn: ({ id, body }: { id: number; body: { password?: string; duration?: { amount: number; unit: Unit } } }) =>
      request(`/users/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
    onSuccess: async (_data, variables) => {
      setNewPassword('');
      await client.invalidateQueries({ queryKey: usersKey });
      toast({ title: variables.body.password ? 'Contraseña cambiada. Copia la nueva URL de lista.' : 'Servicio renovado' });
    },
    onError: showError,
  });

  async function copy(value: string, title: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopyValue('');
      toast({ title });
    } catch {
      setCopyValue(value);
    }
  }

  async function copyList(account: Account) {
    try {
      const response = await request(`/users/${account.id}/list.m3u8`);
      await copy(await response.text(), 'Lista M3U8 copiada');
    } catch (error) {
      showError(error as Error);
    }
  }

  async function copyAccess(account: Account) {
    try {
      const response = await request(`/users/${account.id}/access`);
      const { url } = await response.json();
      await copy(url, 'URL de lista copiada');
    } catch (error) {
      showError(error as Error);
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    create.mutate();
  }

  const matches = available.filter(channel =>
    `${channel.name} ${channel.category ?? ''}`.toLowerCase().includes(search.trim().toLowerCase()));

  return (
    <div className="grid gap-4">
      {screen === 'choose' && <section className="space-y-3 rounded-lg border border-border p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="font-semibold">¿Qué quieres usar para este acceso?</h3>
          <Button type="button" variant="ghost" onClick={() => setScreen('users')}>Volver</Button>
        </div>
        {(Object.keys(accessTypes) as AccessType[]).map(type => (
          <button key={type} type="button" onClick={() => setScreen(type)}
            className="block w-full rounded-lg border border-border p-3 text-left hover:bg-muted">
            <span className="block font-medium">{accessTypes[type].title}</span>
            <span className="block text-sm text-muted-foreground">{accessTypes[type].description}</span>
          </button>
        ))}
      </section>}
      {screen !== 'users' && screen !== 'choose' && <form onSubmit={submit} className="space-y-3 rounded-lg border border-border p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="font-semibold">{accessTypes[screen].title}</h3>
          <Button type="button" variant="ghost" disabled={create.isPending || savePlaylist.isPending} onClick={() => {
            setScreen('choose'); setPlaylistFile(null); setAccessUrl(''); setXtream(null); setCopyValue('');
            setProviderPassword(''); setPassword('');
          }}>Volver</Button>
        </div>
        {mergeMode && <fieldset className="space-y-2" disabled={create.isPending}>
          <legend>Proveedor Xtream</legend>
          <label className="block text-sm">URL del servidor<Input required type="url" value={providerServer} onChange={event => setProviderServer(event.target.value)} /></label>
          <label className="block text-sm">Usuario del proveedor<Input required value={providerUsername} onChange={event => setProviderUsername(event.target.value)} /></label>
          <label className="block text-sm">Clave del proveedor<Input required type="password" value={providerPassword} onChange={event => setProviderPassword(event.target.value)} /></label>
          <label className="block text-sm">Archivo M3U con tus canales<Input required type="file" accept=".m3u,.m3u8" onChange={event => setPlaylistFile(event.target.files?.[0] ?? null)} /></label>
          <p className="text-xs text-muted-foreground">Tus canales aparecerán primero. El reproductor recibirá los enlaces originales, que pueden incluir la clave del proveedor.</p>
        </fieldset>}
        {fileMode ? (
          <div className="space-y-2 rounded border border-border p-3">
            <h4 className="text-sm font-semibold">Lista M3U compartida</h4>
            {shared.isPending && <p className="text-sm">Cargando…</p>}
            {shared.isError && <p className="text-sm text-destructive">No se pudo consultar la lista guardada.</p>}
            {shared.data && <p className="break-words text-sm">{shared.data.filename} · {shared.data.count} canales</p>}
            <label className="block text-sm">{shared.data ? 'Archivo M3U de reemplazo' : 'Archivo M3U'}
              <Input key={fileInputVersion} type="file" accept=".m3u,.m3u8" disabled={create.isPending || savePlaylist.isPending}
                onChange={event => setPlaylistFile(event.target.files?.[0] ?? null)} />
            </label>
            <Button type="button" variant="outline" size="sm"
              disabled={!playlistFile || savePlaylist.isPending || create.isPending}
              onClick={() => { if (playlistFile) savePlaylist.mutate(playlistFile); }}>
              {savePlaylist.isPending ? 'Guardando…' : shared.data ? 'Reemplazar lista' : 'Guardar lista M3U'}
            </Button>
            <p className="text-xs text-muted-foreground">Los cambios se aplican a todas las cuentas M3U cuando el reproductor actualiza la lista.</p>
          </div>
        ) : <>
        <label className="block text-sm">Usuario
          <Input value={username} onChange={event => setUsername(event.target.value)} autoComplete="off"
            required minLength={3} maxLength={32} pattern="[A-Za-z0-9][A-Za-z0-9._\x2D]{2,31}" disabled={create.isPending} />
        </label>
        <label className="block text-sm">Contraseña
          <Input type="password" autoComplete="new-password" value={password} onChange={event => setPassword(event.target.value)}
            required minLength={8} maxLength={128} disabled={create.isPending} />
        </label>
        </>}
        <div className="space-y-1">
          <p className="text-sm">Duración del servicio</p>
          <DurationFields amount={amount} unit={unit} setAmount={setAmount} setUnit={setUnit} />
        </div>
        {!fileMode && !mergeMode && <fieldset disabled={create.isPending} className="space-y-2">
          <legend className="text-sm">Canales asignados ({assigned.length})</legend>
          <Button type="button" size="sm" variant={allAssigned ? 'default' : 'outline'} aria-pressed={allAssigned}
            disabled={!available.length} onClick={() => setSelected(allAssigned ? new Set() : null)}>
            Asignar todo
          </Button>
          <Input aria-label="Buscar canales IPTV" placeholder="Buscar por nombre o categoría" value={search}
            onChange={event => setSearch(event.target.value)} />
          <div className="max-h-56 overflow-y-auto rounded border border-border p-2">
            {channels.isError && <p className="text-sm text-destructive">No se pudieron cargar los canales.</p>}
            {channels.isPending && <p className="text-sm">Cargando canales…</p>}
            {!channels.isPending && !channels.isError && !matches.length && <p className="text-sm">No hay canales HLS para esta búsqueda.</p>}
            {matches.map(channel => (
              <label key={channel.id} className="flex cursor-pointer items-center gap-2 rounded px-2 py-2 text-sm hover:bg-muted">
                <input type="checkbox" checked={selected === null || selected.has(channel.id)} onChange={event => {
                  const checked = event.target.checked;
                  setSelected(current => {
                    const next = new Set(current ?? available.map(item => item.id));
                    if (checked) next.add(channel.id); else next.delete(channel.id);
                    return next;
                  });
                }} />
                <span>{channel.name}</span>
                {channel.category && <span className="ml-auto text-muted-foreground">{channel.category}</span>}
              </label>
            ))}
          </div>
        </fieldset>}
        <Button type="submit" disabled={create.isPending || savePlaylist.isPending || (mergeMode ? !playlistFile : fileMode ? !shared.data : !assigned.length)}>
          {create.isPending ? 'Creando…' : mergeMode ? 'Crear acceso unido' : fileMode ? 'Generar acceso IPTV' : 'Crear usuario IPTV'}
        </Button>
        {(fileMode || mergeMode) && xtream && (
          <dl className="grid gap-1 break-all rounded border border-border p-2 text-sm">
            <div><dt className="inline font-medium">Servidor </dt><dd className="inline">{xtream.server}</dd></div>
            <div><dt className="inline font-medium">Usuario </dt><dd className="inline">{xtream.username}</dd></div>
            <div><dt className="inline font-medium">Clave </dt><dd className="inline">{xtream.password}</dd></div>
          </dl>
        )}
        {accessUrl && (
          <div className="flex flex-wrap items-center gap-2 rounded border border-border p-2">
            <Button type="button" variant="outline" onClick={() => void copy(accessUrl, 'URL de acceso copiada')}>{mergeMode ? 'Copiar M3U de canales' : 'Copiar URL de acceso'}</Button>
            {xtream && <Button type="button" variant="outline" onClick={() => void copy(
              `Servidor: ${xtream.server}\nUsuario: ${xtream.username}\nContraseña: ${xtream.password}`, 'Datos Xtream copiados'
            )}>Copiar datos Xtream</Button>}
            <Button type="button" variant="ghost" onClick={() => { setAccessUrl(''); setXtream(null); setCopyValue(''); setPlaylistFile(null); setScreen('users'); }}>Cerrar</Button>
          </div>
        )}
      </form>}
      {screen === 'users' && <section className="space-y-3 rounded-lg border border-border p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="font-semibold">Usuarios IPTV</h3>
          <Button type="button" onClick={() => { setCopyValue(''); setScreen('choose'); }}>Crear acceso IPTV</Button>
        </div>
        {users.isPending && <p className="text-sm">Cargando usuarios…</p>}
        {users.isError && <p className="text-sm text-destructive">No se pudieron cargar los usuarios IPTV.</p>}
        {users.data?.length === 0 && <p className="text-sm text-muted-foreground">Todavía no hay usuarios IPTV.</p>}
        <p className="text-xs text-muted-foreground">Xtream Codes · Servidor {xtreamBase} · 5 dispositivos simultáneos por cuenta</p>
        {users.data?.map(account => (
          <div key={account.id} className="flex flex-wrap items-center justify-between gap-2 border-b border-border py-2">
            <div>
              <p className="text-sm font-medium">{account.username}</p>
              <p className="text-xs text-muted-foreground">{account.channelIds.length + (account.importedCount ?? 0)} canales · {!account.enabled ? 'Desactivado' :
                account.expiresAt && Date.parse(account.expiresAt) <= Date.now() ? 'Expirado' : 'Activo'}</p>
              <p className="text-xs text-muted-foreground">{account.expiresAt
                ? `Vence el ${new Date(account.expiresAt).toLocaleDateString('es-CO', { timeZone: 'America/Bogota' })}`
                : 'Sin vencimiento asignado'}</p>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant="outline" disabled={!account.enabled} onClick={() => void copyList(account)}>Copiar lista M3U8</Button>
              <Button size="sm" variant="outline" disabled={!account.enabled} onClick={() => void copyAccess(account)}>Copiar URL de lista</Button>
              <Button size="sm" variant="outline" onClick={() => {
                setEditing(editing === account.id ? null : account.id);
                setNewPassword(''); setRenewAmount('30'); setRenewUnit('days');
              }}>Gestionar</Button>
              <Button size="sm" variant="ghost" disabled={changeState.isPending} onClick={() => changeState.mutate(account)}>
                {account.enabled ? 'Desactivar' : 'Activar'}
              </Button>
              <Button size="sm" variant="ghost" className="text-destructive"
                disabled={deleteAccount.isPending} onClick={() => setDeleteTarget(account)}>
                Eliminar acceso
              </Button>
            </div>
            {editing === account.id && (
              <div className="grid w-full gap-3 rounded border border-border p-2 sm:grid-cols-2">
                <form className="space-y-2" onSubmit={event => {
                  event.preventDefault();
                  updateAccount.mutate({ id: account.id, body: { password: newPassword } });
                }}>
                  <Input type="password" autoComplete="new-password" aria-label="Nueva contraseña IPTV"
                    placeholder="Nueva contraseña" required minLength={8} maxLength={128} value={newPassword}
                    onChange={event => setNewPassword(event.target.value)} />
                  <Button type="submit" size="sm" disabled={updateAccount.isPending}>Cambiar contraseña</Button>
                </form>
                <form className="space-y-2" onSubmit={event => {
                  event.preventDefault();
                  updateAccount.mutate({ id: account.id, body: { duration: { amount: Number(renewAmount), unit: renewUnit } } });
                }}>
                  <DurationFields amount={renewAmount} unit={renewUnit} setAmount={setRenewAmount} setUnit={setRenewUnit} />
                  <Button type="submit" size="sm" disabled={updateAccount.isPending}>Añadir tiempo</Button>
                </form>
              </div>
            )}
          </div>
        ))}
      </section>}
      {copyValue && <Textarea aria-label="Texto para copiar" readOnly value={copyValue} onFocus={event => event.target.select()} />}
      <AlertDialog open={deleteTarget !== null} onOpenChange={open => {
        if (!open && !deleteAccount.isPending) setDeleteTarget(null);
      }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>¿Eliminar el acceso IPTV?</AlertDialogTitle>
            <AlertDialogDescription>
              El acceso de {deleteTarget?.username} se borrará de forma permanente. Su usuario y su enlace M3U dejarán de funcionar.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleteAccount.isPending}>Cancelar</AlertDialogCancel>
            <AlertDialogAction className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              disabled={deleteAccount.isPending || !deleteTarget} onClick={event => {
                event.preventDefault();
                if (deleteTarget) deleteAccount.mutate(deleteTarget);
              }}>
              {deleteAccount.isPending ? 'Eliminando…' : 'Eliminar acceso'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
