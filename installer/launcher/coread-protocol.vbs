' CoRead URL protocol handler (coread://start, coread://open).
'
' Registered per-user by tray.ps1 under HKCU\Software\Classes\coread.
' Windows hands the clicked URL to this file via wscript.exe.
'   coread://start -> launch Start-CoRead.vbs at the package root
'   coread://open  -> open Explorer at the package root
'
' ASCII-ONLY ON PURPOSE: Windows Script Host reads .vbs with the system ANSI
' codepage (GBK on Chinese Windows). installer/pack-portable-zip.ps1 rejects
' any non-ASCII byte in .bat/.vbs files, so keep this file plain ASCII.
Option Explicit

Dim args, fso, here, root, rest, cut, shell, cmd, parent
Set args = WScript.Arguments
If args.Count < 1 Then WScript.Quit 0

rest = LCase(Trim(args(0)))
If Left(rest, 9) = "coread://" Then rest = Mid(rest, 10)
cut = InStr(rest, "?")
If cut > 0 Then rest = Left(rest, cut - 1)
cut = InStr(rest, "#")
If cut > 0 Then rest = Left(rest, cut - 1)
rest = Replace(rest, "/", "")

Set fso = CreateObject("Scripting.FileSystemObject")
' Portable: <package root>\internal\coread-protocol.vbs -> root is one level up.
' Dev:      <repo root>\installer\launcher\coread-protocol.vbs -> root is two levels up.
here = fso.GetParentFolderName(WScript.ScriptFullName)
root = fso.GetParentFolderName(here)
If Not fso.FileExists(fso.BuildPath(root, "Start-CoRead.vbs")) Then
  parent = fso.GetParentFolderName(root)
  If fso.FileExists(fso.BuildPath(parent, "Start-CoRead.vbs")) Then root = parent
End If

Set shell = CreateObject("WScript.Shell")
Select Case rest
  Case "start"
    If fso.FileExists(fso.BuildPath(root, "Start-CoRead.vbs")) Then
      cmd = "wscript.exe //nologo """ & fso.BuildPath(root, "Start-CoRead.vbs") & """"
      shell.Run cmd, 1, False
    End If
  Case "open"
    cmd = "explorer.exe /select,""" & root & """"
    shell.Run cmd, 1, False
End Select
WScript.Quit 0
