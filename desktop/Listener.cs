using System.Runtime.InteropServices;
using System.Net;

namespace AccountHub.Desktop;

internal static class Listener
{
    [DllImport("iphlpapi.dll")]
    private static extern uint GetExtendedTcpTable(IntPtr table, ref int size, [MarshalAs(UnmanagedType.Bool)] bool sorted,
        int family, int tableClass, uint reserved);

    // The origin has to be bound exclusively to IPv4 loopback by the expected process.
    public static bool Owns(int port, int pid)
    {
        const int AF_INET = 2, TCP_TABLE_OWNER_PID_LISTENER = 3;
        int length = 0;
        for (int attempt = 0; attempt < 4; attempt++)
        {
            IntPtr table = length == 0 ? IntPtr.Zero : Marshal.AllocHGlobal(length);
            try
            {
                uint result = GetExtendedTcpTable(table, ref length, false, AF_INET, TCP_TABLE_OWNER_PID_LISTENER, 0);
                if (result == 122) continue; // table changed or first size query
                if (result != 0 || table == IntPtr.Zero) return false;
                int count = Marshal.ReadInt32(table);
                bool found = false;
                for (int i = 0; i < count; i++)
                {
                    IntPtr row = table + 4 + i * 24; // MIB_TCPROW_OWNER_PID
                    int localPort = (ushort)IPAddress.NetworkToHostOrder(Marshal.ReadInt16(row, 8));
                    if (localPort != port) continue;
                    int address = Marshal.ReadInt32(row, 4);
                    if (address == 0) return false;
                    if (address != 0x0100007f) continue;
                    if (Marshal.ReadInt32(row, 20) != pid) return false;
                    found = true;
                }
                return found;
            }
            finally { if (table != IntPtr.Zero) Marshal.FreeHGlobal(table); }
        }
        return false;
    }
}
