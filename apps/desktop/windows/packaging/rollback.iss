// Only touch files listed in the trusted inventories. Keep original bytes
// until the new bundle and its Windows registration have both succeeded.
var
  BackupDir, OldBackupDir, Destination: String;
  Saved, OldSaved: TStringList;
  Written: Integer;
  CreatedRoot: Boolean;
  Refusal: String;

function ContainsFile(List: TStringList; Name: String): Boolean;
var I: Integer;
begin
  Result := True;
  for I := 0 to List.Count - 1 do
    if PathSame(Copy(List[I], 65, MaxInt), Name) then exit;
  Result := False;
end;

procedure RemoveParents(Path, Root: String);
var Dir: String;
begin
  Dir := ExtractFileDir(Path);
  while PathStartsWith(Dir, AddBackslash(Root), True) and RemoveDir(PathConvertNormalToSuper(Dir)) do
    Dir := ExtractFileDir(Dir);
end;

{ Unknown runtime files must not silently become part of the next version.
  Leave personal documents outside managed directories untouched. }
function KnownRuntimeFiles(Root, Prefix: String; Files: TStringList): Boolean;
var Entry: TFindRec; Name, Ext: String;
begin
  Result := True;
  if not DirExists(Root) then exit;
  Result := FindFirst(PathConvertNormalToSuper(AddBackslash(Root) + Prefix + '*'), Entry);
  if not Result then exit;
  try
    repeat
      if (Entry.Name = '.') or (Entry.Name = '..') then continue;
      Name := Prefix + Entry.Name;
      if (Entry.Attributes and FILE_ATTRIBUTE_REPARSE_POINT) <> 0 then
        Result := False
      else if (Entry.Attributes and FILE_ATTRIBUTE_DIRECTORY) <> 0 then begin
        if (Prefix = '') and PathStartsWith(Name, '.Rovewire-backup-', True) then
          Result := False
        else if (Prefix <> '') or PathSame(Name, 'app') or PathSame(Name, 'service') or
          PathSame(Name, 'node_modules') or
          PathSame(Name, 'runtime') or PathSame(Name, 'resources') then
          Result := KnownRuntimeFiles(Root, Name + '\', Files);
      end else begin
        Ext := Lowercase(ExtractFileExt(Name));
        if (Prefix <> '') or (Ext = '.dll') or (Ext = '.exe') or
          (Ext = '.node') or PathSame(Name, 'package.json') then
          Result := ContainsFile(Files, Name);
      end;
      if not Result then exit;
    until not FindNext(Entry);
  finally
    FindClose(Entry);
  end;
end;

function BackupFile(Dir, Name: String; Index: Integer): String;
begin
  { Flutter asset paths can already approach the Windows path limit. Keep
    backups flat and disambiguate equal leaf names by their inventory order. }
  Result := AddBackslash(Dir) + IntToStr(Index) + '-' + ExtractFileName(Name) + '.bak';
end;

function EnsureParent(Path: String): Boolean;
begin
  Result := ForceDirectories(PathConvertNormalToSuper(ExtractFileDir(Path)));
end;

function MovePayloadFile(Source, Dest: String): Boolean;
begin
  Result := RenameFile(PathConvertNormalToSuper(Source), PathConvertNormalToSuper(Dest));
end;

function OpenBackup(Root: String; var Backup: String; var List: TStringList): Boolean;
begin
  Result := List <> nil;
  if Result then exit;
  Backup := AddBackslash(Root) + '.Rovewire-backup-' + ExtractFileName(ExpandConstant('{tmp}'));
  Result := CreateDir(PathConvertNormalToSuper(Backup));
  if Result then List := TStringList.Create;
end;

function SaveInventory(Root: String; Files: TStringList; Replacing: Boolean;
  var Backup: String; var List: TStringList): Boolean;
var I: Integer; Entry, Name, Source, Dest: String;
begin
  Result := False;
  if Files.Count = 0 then begin
    Result := True;
    exit;
  end;
  if not SafeProgramDir(Root) or not PlainTree(Root) then exit;
  for I := 0 to Files.Count - 1 do begin
    Entry := Files[I];
    Name := Copy(Entry, 65, MaxInt);
    Source := AddBackslash(Root) + Name;
    if not PlainPath(Source) or DirExists(PathConvertNormalToSuper(Source)) then exit;
    if not FileExists(PathConvertNormalToSuper(Source)) then continue;
    { Repair can replace a damaged current file. Retiring a file or moving
      the installation must never discard edits to the original. }
    if not (Replacing and ContainsFile(Incoming, Name)) and
       (FileDigest(Source) <> Copy(Entry, 1, 64)) then exit;
    if not OpenBackup(Root, Backup, List) then exit;
    { Both roots may be on different volumes. Keep each rename local.
      Even an interrupted backup cannot act as a second installation. }
    Dest := BackupFile(Backup, Name, List.Count);
    if not MovePayloadFile(Source, Dest) then exit;
    List.Add(Entry);
  end;
  Result := True;
end;

function SaveExistingFiles: Boolean;
var I: Integer; Name, Source: String; HadTarget: Boolean;
begin
  Result := False;
  if not SafeProgramDir(Destination) then exit;
  { Recheck the roots and receipts after acquiring the maintenance lock. }
  HadTarget := TargetFiles.Count > 0;
  if TargetError <> '' then exit;
  if HadTarget and (TargetFiles.Count = 0) then exit;
  if not ReadPreviousInventory(PreviousFiles.Count > 0) then begin
    Refusal := CustomMessage('UnverifiedSource');
    exit;
  end;
  if not KnownRuntimeFiles(Destination, '', TargetFiles) or
     ((PreviousFiles.Count > 0) and not KnownRuntimeFiles(PreviousDir, '', PreviousFiles)) then begin
    Refusal := CustomMessage('ForeignRuntime');
    exit;
  end;
  for I := 0 to Incoming.Count - 1 do begin
    Name := Copy(Incoming[I], 65, MaxInt);
    Source := AddBackslash(Destination) + Name;
    if not PlainPath(Source) or DirExists(PathConvertNormalToSuper(Source)) or
       (FileExists(PathConvertNormalToSuper(Source)) and not ContainsFile(TargetFiles, Name)) then exit;
  end;
  if not SaveInventory(PreviousDir, PreviousFiles, False, OldBackupDir, OldSaved) then exit;
  Result := SaveInventory(Destination, TargetFiles, True, BackupDir, Saved);
end;

procedure FinishInventory(Root, Backup: String; var List: TStringList; Restore: Boolean);
var I: Integer; Name, Source, Dest: String; Failed: Boolean;
begin
  if List = nil then exit;
  Failed := False;
  for I := List.Count - 1 downto 0 do begin
    Name := Copy(List[I], 65, MaxInt);
    Source := BackupFile(Backup, Name, I);
    Dest := AddBackslash(Root) + Name;
    try
      if not PlainPath(Source) or not PlainPath(Dest) then begin
        Failed := True;
        continue;
      end;
      if Restore then begin
        if not EnsureParent(Dest) or not MovePayloadFile(Source, Dest) then Failed := True;
      end else begin
        if not DeleteFile(PathConvertNormalToSuper(Source)) then Failed := True;
        RemoveParents(Dest, Root);
      end;
    except
      Failed := True;
    end;
  end;
  if not RemoveDir(PathConvertNormalToSuper(Backup)) then Failed := True;
  List.Free;
  List := nil;
  if Failed then SuppressibleMsgBox(CustomMessage('Recovery') + #13#10 + Backup, mbError, MB_OK, IDOK);
end;

procedure FinishBackup(Restore: Boolean);
begin
  FinishInventory(Destination, BackupDir, Saved, Restore);
  FinishInventory(PreviousDir, OldBackupDir, OldSaved, Restore);
  if not Restore and (PreviousFiles.Count > 0) then RemoveDir(PreviousDir);
end;

{ Canonical resolves the nearest existing ancestor, even for a new folder.
  Compare volume GUIDs so aliases of the same drive share one space budget. }
function PayloadVolume(Dir: String): String;
var Path: String;
begin
  Result := '';
  Path := Canonical(Dir);
  if PathStartsWith(Path, '\\?\Volume{', True) then Result := Copy(Path, 1, Pos('}', Path));
end;

function HasPayloadSpace(Dir, Phase, MessageKey: String; Required: Int64): Boolean;
var Parent: String; Available, Capacity, MissingMiB: Int64;
begin
  Result := False;
  while not DirExists(Dir) do begin
    Parent := ExtractFileDir(Dir);
    if (Parent = '') or (Parent = Dir) then exit;
    Dir := Parent;
  end;
  if not GetSpaceOnDisk64(Dir, Available, Capacity) then begin
    Log('Cannot measure disk space for ' + Phase);
    Refusal := CustomMessage('SpaceUnknown');
    exit;
  end;
#ifdef TestRoot
  { Enough for a bare copy, but too little for the reserve. }
  if ExpandConstant('{param:TESTLOWSPACE|}') = Phase then
    Available := {#PayloadBytes};
#endif
  Result := Available >= Required;
  if not Result then begin
    Log('Rovewire insufficient disk space for ' + Phase + ' (missing bytes ' +
      IntToStr(Required - Available) + ')');
    MissingMiB := (Required - Available + 1048575) div 1048576;
    Refusal := FmtMessage(CustomMessage(MessageKey), [IntToStr(MissingMiB)]);
  end;
end;

{ Copy on the destination volume before publishing a name. A failed or
  truncated copy must never occupy the path needed to restore its predecessor. }
function PublishFile(Source, Dest, Name, Digest: String): Boolean;
var Pending: String;
begin
  Result := False;
  Pending := AddBackslash(BackupDir) + 'incoming.tmp';
  if not PlainPath(Pending) or not PlainPath(Dest) then exit;
  if not CopyFile(PathConvertNormalToSuper(Source), PathConvertNormalToSuper(Pending), True) then begin
    Log('Rovewire could not copy ' + Name + ' (path length ' + IntToStr(Length(Dest)) + ')');
    exit;
  end;
  try
#ifdef TestRoot
    if PathSame(Name, 'service\main.mjs') and (ExpandConstant('{param:TESTINTERRUPT|0}') = 'copy') then begin
      if not SaveStringToFile(PathConvertNormalToSuper(Pending), 'incomplete', False) then exit;
      Log('Rovewire QA truncated pending copy');
    end;
#endif
    if FileDigest(Pending) <> Digest then exit;
    if not PlainPath(Dest) or not EnsureParent(Dest) or not PlainPath(Dest) then exit;
    Result := MovePayloadFile(Pending, Dest);
  finally
    if not Result and PlainPath(Pending) then DeleteFile(PathConvertNormalToSuper(Pending));
  end;
end;

function InstallPayload: Boolean;
var Stage, Name, Source, Dest, TempVolume, TargetVolume: String;
  Count, I: Integer; Peak, Reserve: Int64;
begin
  Result := False;
  WizardForm.StatusLabel.Caption := CustomMessage('Preparing');
  WizardForm.StatusLabel.Update;
  Destination := WizardDirValue;
  TempVolume := PayloadVolume(ExpandConstant('{tmp}'));
  TargetVolume := PayloadVolume(Destination);
  if (TempVolume = '') or (TargetVolume = '') then begin
    Refusal := CustomMessage('SpaceUnknown');
    exit;
  end;
  { Old files already occupy their volumes and move by rename. Reserve 20%
    beyond the new bytes, including both copies if staging shares a volume. }
  Peak := {#PayloadBytes};
  if PathSame(TempVolume, TargetVolume) then Peak := Peak + {#PayloadBytes};
  Reserve := (Peak + 4) div 5;
  if not HasPayloadSpace(ExpandConstant('{tmp}'), 'staging', 'StagingSpace', Peak + Reserve) then exit;
  Stage := ExpandConstant('{tmp}\payload');
  Count := ExtractTemporaryFiles('{tmp}\payload\*');
  if not ReadInventory(Stage, '{#ManifestHash}', Incoming, True) or (Count <> Incoming.Count) then exit;
  { Extraction is now reflected in free space. Recheck before any rename. }
  if not HasPayloadSpace(Destination, 'destination', 'DestinationSpace', {#PayloadBytes} + Reserve) then exit;
  if not BeginMaintenance or not SaveExistingFiles then exit;
  CreatedRoot := not DirExists(Destination);
  if CreatedRoot and not ForceDirectories(PathConvertNormalToSuper(Destination)) then exit;
  if not OpenBackup(Destination, BackupDir, Saved) then exit;
  WizardForm.ProgressGauge.Max := Incoming.Count;
  for I := 0 to Incoming.Count - 1 do begin
    Name := Copy(Incoming[I], 65, MaxInt);
    WizardForm.FilenameLabel.Caption := Name;
    WizardForm.FilenameLabel.Update;
    Source := AddBackslash(Stage) + Name;
    Dest := AddBackslash(Destination) + Name;
    if not PublishFile(Source, Dest, Name, Copy(Incoming[I], 1, 64)) then exit;
    Written := I + 1;
    if FileDigest(Dest) <> Copy(Incoming[I], 1, 64) then exit;
    WizardForm.ProgressGauge.Position := Written;
    WizardForm.ProgressGauge.Update;
#ifdef TestRoot
    if (Written = Count div 2) and (ExpandConstant('{param:TESTINTERRUPT|0}') = '1') then begin
      Log('Rovewire QA interrupted replacement');
      exit;
    end;
#endif
  end;
  WizardForm.FilenameLabel.Caption := '';
  Result := True;
end;

procedure UndoPayload;
var Path: String;
begin
  while Written > 0 do begin
    Written := Written - 1;
    Path := AddBackslash(Destination) + Copy(Incoming[Written], 65, MaxInt);
    try
      if (FileDigest(Path) = Copy(Incoming[Written], 1, 64)) and DeleteFile(PathConvertNormalToSuper(Path)) then
        RemoveParents(Path, Destination);
    except
      Log(GetExceptionMessage);
    end;
  end;
  FinishBackup(True);
  if CreatedRoot then RemoveDir(Destination);
  EndMaintenance;
  CreatedRoot := False;
end;
