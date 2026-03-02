@echo off
SET OPENCLAW_CONFIG=C:\Users\ronth\.openclaw\openclaw-cara.json
SET OPENCLAW_WORKSPACE=C:\Users\ronth\.openclaw\cara-workspace
cd /d "C:\Antigravity Clawbot\openclaw"
node openclaw.mjs gateway start
