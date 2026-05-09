@echo off
setlocal
title Galactic Brain - Desinstallation

echo.
echo ==============================================================
echo   Galactic Brain - Desinstallation
echo ==============================================================
echo.

set /p "CONFIRM=  Confirmer la desinstallation ? (O/N) : "
if /i not "%CONFIRM%"=="O" (
    echo  Annule.
    pause
    exit /b 0
)
echo.

set "DEFAULT_VAULT=%USERPROFILE%\Documents\Obsidian Vault"
if exist "%DEFAULT_VAULT%\.obsidian\plugins\galactic-brain\" (
    rmdir /s /q "%DEFAULT_VAULT%\.obsidian\plugins\galactic-brain"
    echo  [OK] Plugin Obsidian supprime
) else (
    set /p "VAULT=  Chemin coffre Obsidian (ou Entree pour skip) : "
    if defined VAULT (
        if exist "!VAULT!\.obsidian\plugins\galactic-brain\" (
            rmdir /s /q "!VAULT!\.obsidian\plugins\galactic-brain"
            echo  [OK] Plugin Obsidian supprime
        )
    )
)

if exist "%USERPROFILE%\galactic-brain-mcp\" (
    rmdir /s /q "%USERPROFILE%\galactic-brain-mcp"
    echo  [OK] Serveur MCP supprime
)

set "CLAUDE_CONFIG=%APPDATA%\Claude\claude_desktop_config.json"
if exist "%CLAUDE_CONFIG%.galactic-bak" (
    copy /y "%CLAUDE_CONFIG%.galactic-bak" "%CLAUDE_CONFIG%" >nul
    del "%CLAUDE_CONFIG%.galactic-bak"
    echo  [OK] Config Claude restauree
) else if exist "%CLAUDE_CONFIG%" (
    echo  [!] Config Claude trouvee mais pas de sauvegarde.
    echo  [!] Edite manuellement pour retirer "galactic-brain".
)

echo.
echo  Desinstallation terminee.
echo.
pause
