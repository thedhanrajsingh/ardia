import ctypes, subprocess, sys
libc = ctypes.CDLL(None, use_errno=True)
libc.prctl(36, 1, 0, 0, 0)
flag = ctypes.c_int(0)
libc.prctl(37, ctypes.byref(flag), 0, 0, 0)
sys.stderr.write(f"subreaper={flag.value}\n")
sys.exit(subprocess.Popen(sys.argv[1:]).wait())
