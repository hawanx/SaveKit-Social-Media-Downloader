@echo off
rem Installs the SaveKit helper (lets the YouTube "Download" button run yt-dlp).
where node >nul 2>nul || (echo Node.js is needed: winget install OpenJS.NodeJS.LTS & pause & exit /b 1)
node "%~dp0install.js"
pause
