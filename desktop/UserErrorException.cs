namespace AccountHub.Desktop;

// Only messages deliberately written for the dashboard may be shown to the user.
internal sealed class UserErrorException(string message, int status = 0) : InvalidOperationException(message)
{
    public int Status { get; } = status;
}
