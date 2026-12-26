// Only the two public ZIP releases predate Windows installation records.
// Pin their build.json digests, then verify the files they describe.
const
  Zip1224 = '2c84753a3778f4628315fadeba4cf66eb3381866ab405aa8031765ef2b83d2a2';
  Zip1225 = 'b5cb754acf4095ba2fb6709e0393f3189686d213e86c74ba28199fc285d57214';
  BuildFile = 'resources\build.json';
var
  PreviousDir, PreviousVersion, PortableVersion, Receipt: String;
  PreviousFiles, TargetFiles, Incoming: TStringList;
  Success, LeavePrevious: Boolean;

function VersionOrder(A, B: String): Integer;
var Left, Right: TArrayOfString; I: Integer;
begin
  { Compare all six numeric parts. Windows fixed file versions only hold four. }
  Left := StringSplit(A, ['.'], stAll);
  Right := StringSplit(B, ['.'], stAll);
  Result := 1;
  if (GetArrayLength(Left) <> 6) or (GetArrayLength(Right) <> 6) then exit;
  for I := 0 to 5 do begin
    Result := StrToIntDef(Left[I], 1000000) - StrToInt(Right[I]);
    if Result <> 0 then exit;
  end;
end;

function InitializeSetup: Boolean;
var ActiveVersion: String;
begin
  Result := True;
  if RegQueryStringValue(HKCU, 'Software\Microsoft\Windows\CurrentVersion\Uninstall\{#Identity}_is1',
      'DisplayVersion', ActiveVersion) and (VersionOrder(ActiveVersion, '{#ReleaseVersion}') > 0) then begin
    SuppressibleMsgBox(FmtMessage(CustomMessage('NewerInstalled'), [ActiveVersion]), mbError, MB_OK, IDOK);
    Result := False;
  end;
end;

function EmptyDirectory(Dir: String): Boolean;
var Entry: TFindRec;
begin
  Result := True;
  if not DirExists(Dir) then exit;
  Result := FindFirst(AddBackslash(Dir) + '*', Entry);
  if not Result then exit;
  try
    repeat
      Result := (Entry.Name = '.') or (Entry.Name = '..');
      if not Result then exit;
    until not FindNext(Entry);
  finally
    FindClose(Entry);
  end;
end;

function FileDigest(FileName: String): String;
begin
  Result := '';
  if PlainPath(FileName) and FileExists(FileName) then Result := GetSHA256OfFile(FileName);
end;

function ReadInventory(Dir, Digest: String; Files: TStringList; Verify: Boolean): Boolean;
var Lines: TArrayOfString; I: Integer; Line, Path, Hash, Name: String;
begin
  Result := False;
  Files.Clear;
  Path := AddBackslash(Dir) + BuildFile;
  if (Digest = '') or (FileDigest(Path) <> Digest) then exit;
  if not LoadStringsFromFile(Path, Lines) then exit;
  { Read only the canonical format emitted by verify-package.mjs. The pinned
    digest must match before any path from the list may be used. }
  for I := 0 to GetArrayLength(Lines) - 3 do begin
    Line := Lines[I];
    if (Copy(Line, 1, 5) <> '    "') or (Copy(Line, Length(Line) - 3, 4) <> '": {') then continue;
    Name := Copy(Line, 6, Length(Line) - 9);
    if (Name = '') or (Name[1] = '/') or (Pos('..', Name) > 0) or
       (Pos(':', Name) > 0) or (Pos('\', Name) > 0) then exit;
    StringChangeEx(Name, '/', '\', True);
    Line := Trim(Lines[I+2]);
    if (Copy(Line, 1, 11) <> '"sha256": "') or (Length(Line) <> 76) then exit;
    Hash := Copy(Line, 12, 64);
    Path := AddBackslash(Dir) + Name;
    if Verify and (not PlainPath(Path) or not FileExists(Path) or (GetSHA256OfFile(Path) <> Hash)) then exit;
    Files.Add(Hash + Name);
  end;
  Result := Files.Count > 0;
  Files.Add(Digest + BuildFile);
end;

function TargetError: String;
var Dir, Hash: String;
begin
  Result := CustomMessage('BadFolder');
  PortableVersion := '';
  TargetFiles.Clear;
  Dir := WizardDirValue;
  if not SafeProgramDir(Dir) or not PlainPath(ExpandConstant('{#Maintenance}')) then exit;
  if (PreviousDir <> '') and DirExists(PreviousDir) and not PathSame(Dir, PreviousDir)
     and Overlaps(Dir, PreviousDir) then exit;
  if EmptyDirectory(Dir) then begin
    Result := '';
    exit;
  end;
  Hash := FileDigest(AddBackslash(Dir) + BuildFile);
  if Hash = '' then exit;
  if PathSame(Dir, PreviousDir) and (Hash = Receipt) then begin
    if PlainTree(Dir) and ReadInventory(Dir, Hash, TargetFiles, False) then Result := '';
    exit;
  end;
  if Hash = Zip1224 then PortableVersion := '0.0.1.26.1224.1'
  else if Hash = Zip1225 then PortableVersion := '0.0.1.26.1225.1'
  else if Hash = '{#ManifestHash}' then PortableVersion := '{#ReleaseVersion}'
  else exit;
  if VersionOrder(PortableVersion, '{#ReleaseVersion}') > 0 then begin
    Result := FmtMessage(CustomMessage('NewerInstalled'), [PortableVersion]);
    exit;
  end;
  if PlainTree(Dir) and ReadInventory(Dir, Hash, TargetFiles, True) then Result := '';
end;

procedure InitializeWizard;
begin
  PreviousFiles := TStringList.Create;
  TargetFiles := TStringList.Create;
  Incoming := TStringList.Create;
  PreviousDir := GetPreviousData('ProgramFolder', '');
  PreviousVersion := GetPreviousData('DesktopVersion', '');
  Receipt := GetPreviousData('Manifest', '');
end;

procedure RegisterPreviousData(PreviousDataKey: Integer);
begin
  SetPreviousData(PreviousDataKey, 'ProgramFolder', WizardDirValue);
  SetPreviousData(PreviousDataKey, 'DesktopVersion', '{#ReleaseVersion}');
  SetPreviousData(PreviousDataKey, 'Manifest', '{#ManifestHash}');
end;

procedure CurPageChanged(PageID: Integer);
var Heading, Summary, Action, Folder: String;
begin
  if (PageID <> wpSelectDir) and (PageID <> wpReady) then exit;
  if PreviousVersion <> '' then begin
    if VersionOrder(PreviousVersion, '{#ReleaseVersion}') = 0 then begin
      Heading := CustomMessage('Repair');
      Action := CustomMessage('RepairButton');
      Folder := CustomMessage('RepairFolder');
      Summary := FmtMessage(CustomMessage('CurrentVersion'), [PreviousVersion]);
    end else begin
      Heading := CustomMessage('Upgrade');
      Action := CustomMessage('UpgradeButton');
      Folder := CustomMessage('UpgradeFolder');
      Summary := FmtMessage(CustomMessage('Versions'), [PreviousVersion, '{#ReleaseVersion}']);
    end;
  end else if (PageID = wpReady) and (PortableVersion <> '') then begin
    Heading := CustomMessage('Portable');
    Action := CustomMessage('UpgradeButton');
    Summary := FmtMessage(CustomMessage('Versions'), [PortableVersion, '{#ReleaseVersion}']);
  end else exit;
  WizardForm.PageNameLabel.Caption := Heading;
  WizardForm.PageDescriptionLabel.Caption := Summary;
  if PageID = wpSelectDir then begin
    WizardForm.SelectDirLabel.Caption := Folder;
    WizardForm.SelectDirBrowseLabel.Caption := CustomMessage('KeepSettings');
  end else begin
    WizardForm.ReadyLabel.Caption := CustomMessage('KeepSettings');
    WizardForm.NextButton.Caption := Action;
  end;
#ifdef TestRoot
  { Assert the labels and action the actual wizard rendered in silent QA. }
  Log('Rovewire wizard ' + IntToStr(PageID) + ' | ' + WizardForm.PageNameLabel.Caption +
      ' | ' + WizardForm.PageDescriptionLabel.Caption + ' | ' + WizardForm.NextButton.Caption);
#endif
end;

function NextButtonClick(PageID: Integer): Boolean;
var Error: String;
begin
  Result := True;
  if PageID <> wpSelectDir then exit;
  Error := TargetError;
  Result := Error = '';
  if not Result then SuppressibleMsgBox(Error, mbError, MB_OK, IDOK);
end;

function LinkConflict(Link: String): Boolean;
var Base: String;
begin
  { Inno also removes same-name Internet, PIF and legacy folder shortcuts. }
  Base := ChangeFileExt(Link, '');
  Result := FileExists(Base + '.url') or FileExists(Base + '.pif') or
    FileExists(Base + '\target.lnk') or DirExists(Link) or
    (FileExists(Link) and not ShortcutFor(Link, PreviousDir) and not ShortcutFor(Link, WizardDirValue));
end;

#include "rollback.iss"

function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  Result := TargetError;
  if Result <> '' then exit;
  if AppRunning then begin
    Result := CustomMessage('InUse');
    exit;
  end;
  if (PreviousVersion <> '') and (VersionOrder(PreviousVersion, '{#ReleaseVersion}') > 0) then begin
    Result := FmtMessage(CustomMessage('NewerInstalled'), [PreviousVersion]);
    exit;
  end;
  if LinkConflict(ExpandConstant('{#StartMenu}\Rovewire.lnk')) or
    (WizardIsTaskSelected('desktopicon') and LinkConflict(ExpandConstant('{#Desktop}\Rovewire.lnk'))) then begin
    Result := CustomMessage('LinkConflict');
    exit;
  end;
  PreviousFiles.Clear;
  LeavePrevious := False;
  if (PreviousDir <> '') and not PathSame(PreviousDir, WizardDirValue) and
     DirExists(PreviousDir) and not EmptyDirectory(PreviousDir) then begin
    if not SafeProgramDir(PreviousDir) or not PlainTree(PreviousDir) or
       not ReadInventory(PreviousDir, Receipt, PreviousFiles, False) then begin
      { The user may have moved or repurposed the old directory manually. }
      PreviousFiles.Clear;
      LeavePrevious := True;
    end;
  end;
end;

procedure ReportLeftovers(Dir: String);
begin
  SuppressibleMsgBox(CustomMessage('Leftovers') + #13#10 + Dir, mbInformation, MB_OK, IDOK);
end;

procedure CleanOldFiles(OldDir: String; Files: TStringList; Moved: Boolean);
var I: Integer; Entry, Path, Name: String; Failed: Boolean;
begin
  if Files.Count = 0 then exit;
  Failed := False;
  for I := 0 to Files.Count - 1 do begin
    Entry := Files[I];
    Name := Copy(Entry, 65, MaxInt);
    if not Moved and ContainsFile(Incoming, Name) then continue;
    Path := AddBackslash(OldDir) + Name;
    if not FileExists(Path) then continue;
    try
      if (FileDigest(Path) = Copy(Entry, 1, 64)) and DeleteFile(Path) then
        RemoveParents(Path, OldDir)
      else Failed := True;
    except
      Failed := True;
    end;
  end;
  if Moved then begin
    RemoveDir(AddBackslash(OldDir) + 'web\assets');
    RemoveDir(AddBackslash(OldDir) + 'web');
    RemoveDir(OldDir);
  end;
  if Failed then ReportLeftovers(OldDir);
end;

procedure CurStepChanged(Step: TSetupStep);
var Ready: Boolean;
begin
  if Step = ssInstall then begin
    try
      Ready := InstallPayload;
    except
      Log(GetExceptionMessage);
      Ready := False;
    end;
    if not Ready then begin
      UndoPayload;
      SuppressibleMsgBox(CustomMessage('CannotReplace'), mbError, MB_OK, IDOK);
      Abort;
    end;
  end;
  if Step <> ssPostInstall then exit;
  Success := True;
  try
    FinishBackup(False);
    if not WizardIsTaskSelected('desktopicon') then
      RemoveShortcut(ExpandConstant('{#Desktop}\Rovewire.lnk'), PreviousDir);
    CleanOldFiles(WizardDirValue, TargetFiles, False);
    if LeavePrevious or ((PreviousFiles.Count > 0) and Overlaps(PreviousDir, WizardDirValue)) then
      ReportLeftovers(PreviousDir)
    else
      CleanOldFiles(PreviousDir, PreviousFiles, True);
  finally
    EndMaintenance;
  end;
end;

procedure DeinitializeSetup;
begin
  if not Success then UndoPayload;
  if PreviousFiles <> nil then PreviousFiles.Free;
  if TargetFiles <> nil then TargetFiles.Free;
  if Incoming <> nil then Incoming.Free;
end;
