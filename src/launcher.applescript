-- Internet Fast — launcher.
-- Fast path: if the daemon is already running, just open the localhost UI.
-- Otherwise, install it (one admin prompt), wait for it, then open the UI.

on serverUp()
	try
		do shell script "/usr/bin/curl -s -m 2 -o /dev/null http://127.0.0.1:8765/api/status"
		return true
	on error
		return false
	end try
end serverUp

on run
	if not serverUp() then
		set instScript to POSIX path of (path to resource "install.sh")
		try
			do shell script "/bin/sh " & quoted form of instScript with administrator privileges
		on error errMsg number errNum
			if errNum is not -128 then
				display dialog "Internet Fast setup failed:" & return & errMsg buttons {"OK"} default button 1 with icon caution
			end if
			return
		end try
		repeat 40 times
			if serverUp() then exit repeat
			delay 0.3
		end repeat
	end if
	open location "http://127.0.0.1:8765/"
end run
