// Check every ancestor, including an existing parent of a new directory.
function Attributes(Name: String): Cardinal;
  external 'GetFileAttributesW@kernel32.dll stdcall';
function OpenDirectory(Name: String; Access, Share: Cardinal; Security: NativeUInt;
  Disposition, Flags: Cardinal; Template: NativeUInt): NativeInt;
  external 'CreateFileW@kernel32.dll stdcall';
function FinalPath(Handle: NativeInt; Buffer: String; Size, Flags: Cardinal): Cardinal;
  external 'GetFinalPathNameByHandleW@kernel32.dll stdcall';
function ReleaseHandle(Handle: NativeInt): Boolean;
  external 'CloseHandle@kernel32.dll stdcall';

function PlainPath(Path: String): Boolean;
var A: Cardinal; Parent: String;
begin
  Result := False;
  if Copy(Path, 2, 2) <> ':\' then exit;
  repeat
    { These Win32 calls do not inherit Inno's long path handling. }
    A := Attributes(PathConvertNormalToSuper(Path));
    if A = $FFFFFFFF then begin
      if (DLLGetLastError <> 2) and (DLLGetLastError <> 3) then exit;
    end else if (A and FILE_ATTRIBUTE_REPARSE_POINT) <> 0 then exit;
    Parent := ExtractFileDir(Path);
    if Parent = Path then break;
    Path := Parent;
  until False;
  Result := True;
end;

// Resolve the nearest existing parent to a volume GUID path. Two drive
// letters or a short name can point at the very same installation.
function Canonical(Path: String): String;
var Buffer, Suffix: String; N: Cardinal; Handle: NativeInt;
begin
  Result := '';
  Path := RemoveBackslashUnlessRoot(ExpandFileName(Path));
  if Copy(Path, 2, 2) <> ':\' then exit;
  Suffix := '';
  while (Length(Path) > 3) and not DirExists(Path) do begin
    Suffix := '\' + ExtractFileName(Path) + Suffix;
    Path := ExtractFileDir(Path);
  end;
  { OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS for a directory handle. }
  Handle := OpenDirectory(PathConvertNormalToSuper(Path), 0, 7, 0, 3, $02000000, 0);
  if Handle = -1 then exit;
  try
    SetLength(Buffer, 32768);
    N := FinalPath(Handle, Buffer, Length(Buffer), 1);
    if (N = 0) or (N >= Cardinal(Length(Buffer))) then exit;
    Path := Copy(Buffer, 1, N);
  finally
    ReleaseHandle(Handle);
  end;
  if Suffix = '' then Result := RemoveBackslashUnlessRoot(Path)
  else Result := AddBackslash(Path) + Copy(Suffix, 2, Length(Suffix));
end;

function Overlaps(A, B: String): Boolean;
begin
  A := Canonical(A);
  B := Canonical(B);
  Result := (A = '') or (B = '') or PathStartsWith(AddBackslash(A), AddBackslash(B), True)
    or PathStartsWith(AddBackslash(B), AddBackslash(A), True);
end;

function SafeProgramDir(Dir: String): Boolean;
begin
  Result := (Length(Dir) > 3) and PlainPath(Dir) and
    not Overlaps(Dir, ExpandConstant('{#DataDir}')) and
    not Overlaps(Dir, ExpandConstant('{#Maintenance}')) and
    not PathStartsWith(AddBackslash(Canonical(ExpandConstant('{#Desktop}'))), AddBackslash(Canonical(Dir)), True) and
    not PathStartsWith(AddBackslash(Canonical(ExpandConstant('{#StartMenu}'))), AddBackslash(Canonical(Dir)), True);
#ifdef TestRoot
  Result := Result and PathStartsWith(Canonical(Dir), AddBackslash(Canonical('{#TestRoot}')), True);
#endif
end;

function PlainTree(Dir: String): Boolean;
var Entry: TFindRec;
begin
  Result := PlainPath(Dir);
  if not Result or not DirExists(PathConvertNormalToSuper(Dir)) then exit;
  Result := FindFirst(PathConvertNormalToSuper(AddBackslash(Dir) + '*'), Entry);
  if not Result then exit;
  try
    repeat
      if (Entry.Name <> '.') and (Entry.Name <> '..') then begin
        Result := (Entry.Attributes and FILE_ATTRIBUTE_REPARSE_POINT) = 0;
        if Result and ((Entry.Attributes and FILE_ATTRIBUTE_DIRECTORY) <> 0) then
          Result := PlainTree(AddBackslash(Dir) + Entry.Name);
        if not Result then exit;
      end;
    until not FindNext(Entry);
  finally
    FindClose(Entry);
  end;
end;

function ShortcutFor(Link, Dir: String): Boolean;
var Shell, Folder, Item, Shortcut: Variant; Target, Expected: String;
begin
  Result := False;
  if (Dir = '') or not FileExists(Link) then exit;
  try
    { Read Unicode paths, including on systems with a different code page. }
    Shell := CreateOleObject('Shell.Application');
    Folder := Shell.NameSpace(ExtractFileDir(Link));
    Item := Folder.ParseName(ExtractFileName(Link));
    Shortcut := Item.GetLink;
    if Shortcut.Arguments <> '' then exit;
    Target := Shortcut.Path;
    Expected := AddBackslash(Dir) + 'Rovewire.exe';
    Result := PathSame(Target, Expected) or
      ((ExtractFileName(Target) = 'Rovewire.exe') and (Canonical(Expected) <> '') and
       PathSame(Canonical(Target), Canonical(Expected)));
  except
    Log('Cannot inspect existing shortcut.');
  end;
end;

procedure RemoveShortcut(Link, Dir: String);
begin
  if not ShortcutFor(Link, Dir) then exit;
#ifndef TestRoot
  { Changing the desktop preference during an update should leave pins alone. }
  if IsUninstaller then UnpinShellLink(Link);
#endif
  DeleteFile(Link);
end;

#ifndef TestRoot
// Portable versions have no application mutex. Probe the current user's
// persistent wake pipe without sending a wake request.
type
  TTokenUser = record
    Sid: NativeUInt;
    Storage: array[0..95] of Byte;
  end;

function TokenInfo(Token: NativeInt; Kind: Integer; var Info: TTokenUser;
  Size: Cardinal; var N: Cardinal): Boolean;
  external 'GetTokenInformation@advapi32.dll stdcall';
function SidString(Sid: NativeUInt; var Text: NativeUInt): Boolean;
  external 'ConvertSidToStringSidW@advapi32.dll stdcall';
function CopySid(Dest: String; Src: NativeUInt; Length: Integer): NativeUInt;
  external 'lstrcpynW@kernel32.dll stdcall';
function LocalFree(Ptr: NativeUInt): NativeUInt;
  external 'LocalFree@kernel32.dll stdcall';
function WaitNamedPipe(Name: String; Timeout: Cardinal): Boolean;
  external 'WaitNamedPipeW@kernel32.dll stdcall';

function PortableRunning: Boolean;
var Info: TTokenUser; N: Cardinal; Text: NativeUInt; Sid: String;
begin
  { An inaccessible endpoint is not evidence that the old service stopped. }
  Result := True;
  { GetCurrentProcessToken pseudo handle and TokenUser information class. }
  if not TokenInfo(-4, 1, Info, SizeOf(Info), N) or not SidString(Info.Sid, Text) then exit;
  try
    SetLength(Sid, 256);
    if CopySid(Sid, Text, Length(Sid)) = 0 then exit;
    if Pos(#0, Sid) <= 1 then exit;
    SetLength(Sid, Pos(#0, Sid) - 1);
    { ERROR_FILE_NOT_FOUND is the only clear absence. A busy pipe times out. }
    Result := WaitNamedPipe('\\.\pipe\Rovewire.Wake.' + Sid, 1) or (DLLGetLastError <> 2);
  finally
    LocalFree(Text);
  end;
end;
#endif

function AppRunning: Boolean;
begin
  Result := CheckForMutexes('{#Running}');
#ifndef TestRoot
  Result := Result or PortableRunning;
#endif
end;

// The launcher publishes Running before checking Maintenance. Publish
// Maintenance first here, then recheck Running to close the startup race.
// This lock is shorter lived than SetupMutex so the Finish action can launch.
var MaintenanceHandle: NativeInt;

function CreateMarker(Security: NativeUInt; Owned: Integer; Name: String): NativeInt;
  external 'CreateMutexW@kernel32.dll stdcall';

procedure EndMaintenance;
begin
  if MaintenanceHandle <> 0 then begin
    ReleaseHandle(MaintenanceHandle);
    MaintenanceHandle := 0;
  end;
end;

function BeginMaintenance: Boolean;
begin
  MaintenanceHandle := CreateMarker(0, 0, 'Local\{#Identity}.Maintenance');
  Result := (MaintenanceHandle <> 0) and (DLLGetLastError <> 183) and not AppRunning;
  if not Result then EndMaintenance;
end;
