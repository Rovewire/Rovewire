// Only touch files listed in the trusted inventories. Keep original bytes
// until the new bundle and its Windows registration have both succeeded.
var
  BackupDir, Destination: String;
  Saved: TStringList;
  Written: Integer;
  CreatedRoot, CreatedAssets: Boolean;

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
  while PathStartsWith(Dir, AddBackslash(Root), True) and RemoveDir(Dir) do
    Dir := ExtractFileDir(Dir);
end;

function SaveExistingFiles: Boolean;
var I: Integer; Name, Source, Dest: String;
begin
  Result := False;
  if not SafeProgramDir(Destination) then exit;
  for I := 0 to Incoming.Count - 1 do begin
    Name := Copy(Incoming[I], 65, MaxInt);
    Source := AddBackslash(Destination) + Name;
    if not PlainPath(Source) or DirExists(Source) then exit;
    if not FileExists(Source) then continue;
    if not ContainsFile(TargetFiles, Name) then exit;
    if Saved = nil then begin
      BackupDir := AddBackslash(Destination) + '.Rovewire-backup-' + ExtractFileName(ExpandConstant('{tmp}'));
      if not CreateDir(BackupDir) then exit;
      Saved := TStringList.Create;
    end;
    Dest := AddBackslash(BackupDir) + Name;
    if not ForceDirectories(ExtractFileDir(Dest)) or not RenameFile(Source, Dest) then begin
      RemoveParents(Dest, BackupDir);
      exit;
    end;
    Saved.Add(Incoming[I]);
  end;
  Result := True;
end;

procedure FinishBackup(Restore: Boolean);
var I: Integer; Entry, Name, Source, Dest: String; Failed: Boolean;
begin
  if Saved = nil then exit;
  Failed := False;
  for I := Saved.Count - 1 downto 0 do begin
    Entry := Saved[I];
    Name := Copy(Entry, 65, MaxInt);
    Source := AddBackslash(BackupDir) + Name;
    Dest := AddBackslash(Destination) + Name;
    try
      if not PlainPath(Source) or not PlainPath(Dest) then begin
        Failed := True;
        continue;
      end;
      if Restore then begin
        { Never overwrite a file placed here by someone else during setup. }
        if not ForceDirectories(ExtractFileDir(Dest)) or not RenameFile(Source, Dest) then Failed := True;
      end else if not DeleteFile(Source) then Failed := True;
      RemoveParents(Source, BackupDir);
    except
      Failed := True;
    end;
  end;
  RemoveDir(BackupDir);
  Saved.Free;
  Saved := nil;
  if Failed then SuppressibleMsgBox(CustomMessage('Recovery') + #13#10 + BackupDir, mbError, MB_OK, IDOK);
end;

function InstallPayload: Boolean;
var Stage, Name, Source, Dest: String; Count, I: Integer;
begin
  Result := False;
  WizardForm.StatusLabel.Caption := CustomMessage('Preparing');
  WizardForm.StatusLabel.Update;
  Stage := ExpandConstant('{tmp}\payload');
  Count := ExtractTemporaryFiles('{tmp}\payload\*');
  if not ReadInventory(Stage, '{#ManifestHash}', Incoming, True) or (Count <> Incoming.Count) then exit;
  Destination := WizardDirValue;
  if not BeginMaintenance or not SaveExistingFiles then exit;
  CreatedRoot := not DirExists(Destination);
  WizardForm.ProgressGauge.Max := Incoming.Count;
  for I := 0 to Incoming.Count - 1 do begin
    Name := Copy(Incoming[I], 65, MaxInt);
    WizardForm.FilenameLabel.Caption := Name;
    WizardForm.FilenameLabel.Update;
    Source := AddBackslash(Stage) + Name;
    Dest := AddBackslash(Destination) + Name;
    if not PlainPath(Dest) or not ForceDirectories(ExtractFileDir(Dest)) or
       not CopyFile(Source, Dest, True) then exit;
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
  Dest := AddBackslash(Destination) + 'web\assets';
  CreatedAssets := not DirExists(Dest);
  Result := PlainPath(Dest) and ForceDirectories(Dest);
end;

procedure UndoPayload;
var Path: String;
begin
  if CreatedAssets then RemoveDir(AddBackslash(Destination) + 'web\assets');
  while Written > 0 do begin
    Written := Written - 1;
    Path := AddBackslash(Destination) + Copy(Incoming[Written], 65, MaxInt);
    try
      if (FileDigest(Path) = Copy(Incoming[Written], 1, 64)) and DeleteFile(Path) then
        RemoveParents(Path, Destination);
    except
      Log(GetExceptionMessage);
    end;
  end;
  FinishBackup(True);
  if CreatedRoot then RemoveDir(Destination);
  EndMaintenance;
  CreatedAssets := False;
  CreatedRoot := False;
end;
