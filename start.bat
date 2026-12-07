@echo off
title Metfone Express Commission Portal
echo Starting Metfone Express Commission Portal...
start "" http://localhost:3000
node "%~dp0server.js"
pause
