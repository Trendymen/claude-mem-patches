Option Explicit
' Run a command hidden (window style 0) without flashing a console window and forward its exit code.

Function QuoteArg(arg)
  Dim s, i, ch, bsCount, result
  s = CStr(arg)
  If Len(s) = 0 Then
    QuoteArg = """"""
    Exit Function
  End If
  bsCount = 0
  result = """"
  For i = 1 To Len(s)
    ch = Mid(s, i, 1)
    If ch = "\" Then
      bsCount = bsCount + 1
    ElseIf ch = """" Then
      result = result & String(bsCount * 2 + 1, "\") & """"
      bsCount = 0
    Else
      If bsCount > 0 Then
        result = result & String(bsCount, "\")
        bsCount = 0
      End If
      result = result & ch
    End If
  Next
  If bsCount > 0 Then
    result = result & String(bsCount * 2, "\")
  End If
  result = result & """"
  QuoteArg = result
End Function

If WScript.Arguments.Count < 1 Then
  WScript.Quit 1
End If

Dim idx, cmd, shell, exitCode
cmd = ""
For idx = 0 To WScript.Arguments.Count - 1
  If idx > 0 Then cmd = cmd & " "
  cmd = cmd & QuoteArg(WScript.Arguments(idx))
Next

Set shell = WScript.CreateObject("WScript.Shell")
exitCode = shell.Run(cmd, 0, True)
WScript.Quit exitCode
