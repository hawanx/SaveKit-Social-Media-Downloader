@echo off
rem Removes the SaveKit helper registration (the files in this folder stay).
reg delete "HKCU\Software\Google\Chrome\NativeMessagingHosts\com.savekit.ytdlp" /f >nul 2>nul
reg delete "HKCU\Software\Microsoft\Edge\NativeMessagingHosts\com.savekit.ytdlp" /f >nul 2>nul
reg delete "HKCU\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\com.savekit.ytdlp" /f >nul 2>nul
echo SaveKit helper removed.
pause
