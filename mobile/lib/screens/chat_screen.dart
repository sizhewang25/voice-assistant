import 'package:material_ui/material_ui.dart';

import '../controllers/chat_controller.dart';
import '../models/chat_models.dart';

/// Shared minimal chat screen for the local, no-backend milestone.
class ChatScreen extends StatefulWidget {
  const ChatScreen({super.key, this.controller});

  final ChatController? controller;

  @override
  State<ChatScreen> createState() => _ChatScreenState();
}

class _ChatScreenState extends State<ChatScreen> {
  late ChatController _controller;
  late bool _ownsController;
  final TextEditingController _textController = TextEditingController();
  final ScrollController _scrollController = ScrollController();

  @override
  void initState() {
    super.initState();
    _attachController(widget.controller);
  }

  @override
  void didUpdateWidget(covariant ChatScreen oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.controller != widget.controller) {
      _detachController();
      _attachController(widget.controller);
    }
  }

  void _attachController(ChatController? injected) {
    if (injected != null) {
      _controller = injected;
      _ownsController = false;
    } else {
      _controller = ChatController();
      _ownsController = true;
    }
    _controller.addListener(_handleControllerChanged);
  }

  void _detachController() {
    _controller.removeListener(_handleControllerChanged);
    if (_ownsController) {
      _controller.dispose();
    }
  }

  void _handleControllerChanged() {
    if (!mounted) {
      return;
    }
    setState(() {});
  }

  void _handleInputChanged(String _) {
    if (_controller.state.inputError != null) {
      _controller.clearInputError();
    } else {
      setState(() {});
    }
  }

  void _handleSend() {
    final bool accepted = _controller.submit(_textController.text);
    if (accepted) {
      _textController.clear();
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (!mounted || !_scrollController.hasClients) {
          return;
        }
        _scrollController.jumpTo(_scrollController.position.maxScrollExtent);
      });
    }
  }

  @override
  void dispose() {
    _detachController();
    _textController.dispose();
    _scrollController.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final ChatState state = _controller.state;
    final ColorScheme colorScheme = Theme.of(context).colorScheme;

    return Scaffold(
      appBar: AppBar(
        backgroundColor: colorScheme.inversePrimary,
        title: const Text('Voice Assistant'),
        actions: <Widget>[
          IconButton(
            key: const Key('clear_history_button'),
            tooltip: 'Clear local messages',
            onPressed: state.messages.isEmpty ? null : _controller.clearHistory,
            icon: const Icon(Icons.delete_outline),
          ),
        ],
      ),
      body: Column(
        children: <Widget>[
          _ConnectionStatusBanner(status: state.connectionStatus),
          if (state.lastError != null)
            _ErrorBanner(
              error: state.lastError!,
              onDismiss: _controller.dismissError,
            ),
          if (state.historyTruncated)
            _TruncationBanner(
              maxHistoryLength: _controller.config.maxHistoryLength,
              droppedCount: state.droppedMessageCount,
            ),
          Expanded(
            child: state.messages.isEmpty
                ? const _EmptyConversationView()
                : ListView.builder(
                    key: const Key('message_list'),
                    controller: _scrollController,
                    padding: const EdgeInsets.all(16),
                    itemCount: state.messages.length,
                    itemBuilder: (BuildContext context, int index) {
                      return _MessageBubble(message: state.messages[index]);
                    },
                  ),
          ),
          _Composer(
            textController: _textController,
            inputError: state.inputError,
            isSending: state.isSending,
            maxInputLength: _controller.config.maxInputLength,
            onChanged: _handleInputChanged,
            onSend: _handleSend,
            onCancel: _controller.cancelActiveTurn,
          ),
        ],
      ),
    );
  }
}

class _ConnectionStatusBanner extends StatelessWidget {
  const _ConnectionStatusBanner({required this.status});

  final ConnectionStatus status;

  @override
  Widget build(BuildContext context) {
    final ColorScheme colorScheme = Theme.of(context).colorScheme;

    final (
      IconData icon,
      String title,
      String subtitle,
      Color bg,
      Color fg,
    ) = switch (status) {
      ConnectionStatus.notConfigured => (
        Icons.cloud_off_outlined,
        'Not configured (offline)',
        'No backend server or model provider is configured.',
        colorScheme.secondaryContainer,
        colorScheme.onSecondaryContainer,
      ),
      ConnectionStatus.pending => (
        Icons.hourglass_empty,
        'Pending local check',
        'Waiting for the current action to finish or be cancelled.',
        colorScheme.primaryContainer,
        colorScheme.onPrimaryContainer,
      ),
      ConnectionStatus.cancelled => (
        Icons.cancel_outlined,
        'Request cancelled',
        'The pending action was cancelled locally.',
        colorScheme.secondaryContainer,
        colorScheme.onSecondaryContainer,
      ),
      ConnectionStatus.error => (
        Icons.error_outline,
        'Model provider not configured',
        'Local-only mode. No backend request was sent.',
        colorScheme.errorContainer,
        colorScheme.onErrorContainer,
      ),
    };

    return Container(
      key: const Key('connection_status_banner'),
      width: double.infinity,
      color: bg,
      padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 10),
      child: Row(
        children: <Widget>[
          Icon(icon, color: fg, size: 20),
          const SizedBox(width: 12),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Text(
                  title,
                  style: Theme.of(context).textTheme.labelLarge
                      ?.copyWith(color: fg, fontWeight: FontWeight.w600),
                ),
                Text(
                  subtitle,
                  style: Theme.of(context).textTheme.bodySmall
                      ?.copyWith(color: fg),
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }
}

class _ErrorBanner extends StatelessWidget {
  const _ErrorBanner({required this.error, required this.onDismiss});

  final ChatError error;
  final VoidCallback onDismiss;

  @override
  Widget build(BuildContext context) {
    final ColorScheme colorScheme = Theme.of(context).colorScheme;

    return Material(
      key: const Key('error_banner'),
      color: colorScheme.errorContainer,
      child: Padding(
        padding: const EdgeInsets.fromLTRB(16, 10, 8, 10),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Icon(
              Icons.warning_amber_rounded,
              color: colorScheme.onErrorContainer,
              size: 20,
            ),
            const SizedBox(width: 12),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Text(
                    error.message,
                    style: Theme.of(context).textTheme.bodyMedium
                        ?.copyWith(color: colorScheme.onErrorContainer),
                  ),
                  const SizedBox(height: 2),
                  Text(
                    'Code: ${error.code}',
                    style: Theme.of(context).textTheme.bodySmall?.copyWith(
                      color: colorScheme.onErrorContainer,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                ],
              ),
            ),
            IconButton(
              key: const Key('dismiss_error_button'),
              tooltip: 'Dismiss error',
              onPressed: onDismiss,
              icon: Icon(Icons.close, color: colorScheme.onErrorContainer),
            ),
          ],
        ),
      ),
    );
  }
}

class _TruncationBanner extends StatelessWidget {
  const _TruncationBanner({
    required this.maxHistoryLength,
    required this.droppedCount,
  });

  final int maxHistoryLength;
  final int droppedCount;

  @override
  Widget build(BuildContext context) {
    final ColorScheme colorScheme = Theme.of(context).colorScheme;

    return Container(
      key: const Key('truncation_banner'),
      width: double.infinity,
      padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 8),
      decoration: BoxDecoration(
        color: colorScheme.surface,
        border: Border(bottom: BorderSide(color: colorScheme.outline)),
      ),
      child: Row(
        children: <Widget>[
          Icon(
            Icons.info_outline,
            size: 16,
            color: colorScheme.onSurfaceVariant,
          ),
          const SizedBox(width: 8),
          Expanded(
            child: Text(
              'Local history limit reached ($maxHistoryLength messages). '
              'Dropped $droppedCount oldest.',
              style: Theme.of(context).textTheme.bodySmall
                  ?.copyWith(color: colorScheme.onSurfaceVariant),
            ),
          ),
        ],
      ),
    );
  }
}

class _EmptyConversationView extends StatelessWidget {
  const _EmptyConversationView();

  @override
  Widget build(BuildContext context) {
    final ColorScheme colorScheme = Theme.of(context).colorScheme;

    return Center(
      key: const Key('empty_conversation'),
      child: Padding(
        padding: const EdgeInsets.all(24),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            Icon(
              Icons.chat_bubble_outline,
              size: 40,
              color: colorScheme.onSurfaceVariant,
            ),
            const SizedBox(height: 12),
            Text(
              'No messages yet',
              style: Theme.of(context).textTheme.titleMedium,
            ),
            const SizedBox(height: 6),
            Text(
              'Send a message to verify the local chat UI. No model provider '
              'or backend server is configured, so sending displays an honest '
              'error instead of a reply.',
              textAlign: TextAlign.center,
              style: Theme.of(context).textTheme.bodyMedium
                  ?.copyWith(color: colorScheme.onSurfaceVariant),
            ),
          ],
        ),
      ),
    );
  }
}

class _MessageBubble extends StatelessWidget {
  const _MessageBubble({required this.message});

  final ChatMessage message;

  @override
  Widget build(BuildContext context) {
    final ColorScheme colorScheme = Theme.of(context).colorScheme;

    return Align(
      alignment: Alignment.centerRight,
      child: Container(
        key: ValueKey<String>('message_${message.id}'),
        margin: const EdgeInsets.only(bottom: 12),
        padding: const EdgeInsets.all(12),
        constraints: const BoxConstraints(maxWidth: 420),
        decoration: BoxDecoration(
          color: colorScheme.primaryContainer,
          borderRadius: BorderRadius.circular(12),
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Text(
              'You (local only)',
              style: Theme.of(context).textTheme.labelSmall?.copyWith(
                color: colorScheme.onPrimaryContainer,
                fontWeight: FontWeight.w600,
              ),
            ),
            const SizedBox(height: 4),
            Text(
              message.text,
              style: Theme.of(context).textTheme.bodyMedium
                  ?.copyWith(color: colorScheme.onPrimaryContainer),
            ),
            if (message.errorCode != null) ...<Widget>[
              const SizedBox(height: 6),
              Text(
                'Not sent • ${message.errorCode}',
                style: Theme.of(context).textTheme.labelSmall
                    ?.copyWith(color: colorScheme.onPrimaryContainer),
              ),
            ],
          ],
        ),
      ),
    );
  }
}

class _Composer extends StatelessWidget {
  const _Composer({
    required this.textController,
    required this.inputError,
    required this.isSending,
    required this.maxInputLength,
    required this.onChanged,
    required this.onSend,
    required this.onCancel,
  });

  final TextEditingController textController;
  final String? inputError;
  final bool isSending;
  final int maxInputLength;
  final ValueChanged<String> onChanged;
  final VoidCallback onSend;
  final VoidCallback onCancel;

  @override
  Widget build(BuildContext context) {
    final ColorScheme colorScheme = Theme.of(context).colorScheme;
    final int currentLength = textController.text.length;

    return SafeArea(
      top: false,
      child: Container(
        padding: const EdgeInsets.fromLTRB(16, 12, 16, 12),
        decoration: BoxDecoration(
          color: colorScheme.surface,
          border: Border(top: BorderSide(color: colorScheme.outline)),
        ),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: <Widget>[
            TextField(
              key: const Key('message_input'),
              controller: textController,
              minLines: 1,
              maxLines: 4,
              textInputAction: TextInputAction.send,
              onChanged: onChanged,
              onSubmitted: (_) => onSend(),
              decoration: InputDecoration(
                labelText: 'Message',
                hintText: 'Type a local message...',
                errorText: inputError,
                helperText: '$currentLength/$maxInputLength characters',
                border: const OutlineInputBorder(),
                isDense: true,
              ),
            ),
            const SizedBox(height: 10),
            Row(
              mainAxisAlignment: MainAxisAlignment.end,
              children: <Widget>[
                OutlinedButton(
                  key: const Key('cancel_button'),
                  onPressed: isSending ? onCancel : null,
                  child: const Text('Cancel'),
                ),
                const SizedBox(width: 8),
                FilledButton(
                  key: const Key('send_button'),
                  onPressed: isSending ? null : onSend,
                  child: Text(isSending ? 'Pending...' : 'Send'),
                ),
              ],
            ),
          ],
        ),
      ),
    );
  }
}
