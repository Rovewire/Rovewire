var
  Purge: Boolean;

function InitializeUninstall: Boolean;
var Dir: String;
begin
  { Keep Setup out until the temporary uninstaller has finished as well. }
  if CheckForMutexes('Local\{#Identity}.Setup') then begin
    SuppressibleMsgBox(CustomMessage('Busy'), mbError, MB_OK, IDOK);
    Result := False;
    exit;
  end;
  CreateMutex('Local\{#Identity}.Setup');
  Dir := ExpandConstant('{app}');
  Result := SafeProgramDir(Dir) and PlainTree(Dir);
  if not Result then begin
    SuppressibleMsgBox(CustomMessage('UnsafeUninstall'), mbError, MB_OK, IDOK);
    exit;
  end;
  Result := not AppRunning;
  if not Result then SuppressibleMsgBox(CustomMessage('InUse'), mbError, MB_OK, IDOK);
end;

function AskToRemoveData(Data: String): Boolean;
begin
  Result := False;
  if UninstallSilent then begin
#ifdef TestRoot
    Result := ExpandConstant('{param:PURGEDATA|0}') = '1';
#endif
    exit;
  end;
  if TaskDialogMsgBox(CustomMessage('DataQuestion'),
    CustomMessage('DataDetails') + #13#10#13#10 + Data, mbConfirmation,
    MB_YESNO, [CustomMessage('Keep'), CustomMessage('Remove')], 0) = IDNO then
    Result := MsgBox(CustomMessage('ConfirmPurge'), mbConfirmation, MB_YESNO or MB_DEFBUTTON2) = IDYES;
end;

function ClearData(Data: String): Boolean;
var Areas: TArrayOfString; I: Integer; Dir: String;
begin
  { Do not follow links, expand user-supplied paths or delete unknown siblings.
    Check the entire tree before deleting the first item. }
  Result := not AppRunning and PlainTree(Data);
  if not Result then exit;
  Areas := ['config', 'gateway', 'logs', 'tmp', 'home', 'launcher', 'adapters', 'hosts', 'workbench'];
  for I := 0 to GetArrayLength(Areas) - 1 do begin
    Dir := AddBackslash(Data) + Areas[I];
    if DirExists(Dir) and (not PlainPath(Dir) or not DelTree(Dir, True, True, True)) then Result := False;
  end;
  RemoveDir(Data);
end;

procedure RemoveProgram(Dir: String);
var Files: TStringList;
begin
  if EmptyDirectory(Dir) then exit;
  Files := TStringList.Create;
  try
    { A manually moved app may have left another project at the same path.
      Remove only payload files that still match our embedded inventory. }
    if ReadInventory(Dir, '{#ManifestHash}', Files, False) then
      CleanOldFiles(Dir, Files)
    else ReportLeftovers(Dir);
  finally
    Files.Free;
  end;
end;

procedure CurUninstallStepChanged(Step: TUninstallStep);
var Data, Dir: String;
begin
  Data := ExpandConstant('{#DataDir}');
  if Step = usUninstall then begin
    Dir := ExpandConstant('{app}');
    Purge := DirExists(Data) and AskToRemoveData(Data);
    if not BeginMaintenance then begin
      SuppressibleMsgBox(CustomMessage('InUse'), mbError, MB_OK, IDOK);
      Abort;
    end;
    if not SafeProgramDir(Dir) or not PlainTree(Dir) then begin
      SuppressibleMsgBox(CustomMessage('UnsafeUninstall'), mbError, MB_OK, IDOK);
      Abort;
    end;
    RemoveShortcut(ExpandConstant('{#Desktop}\Rovewire.lnk'), Dir);
    RemoveShortcut(ExpandConstant('{#StartMenu}\Rovewire.lnk'), Dir);
    RemoveProgram(Dir);
  end else if Step = usPostUninstall then begin
    if Purge and not ClearData(Data) then
      SuppressibleMsgBox(CustomMessage('PurgeFailed') + #13#10#13#10 + Data, mbInformation, MB_OK, IDOK);
    EndMaintenance;
  end;
end;

procedure DeinitializeUninstall;
begin
  EndMaintenance;
end;
