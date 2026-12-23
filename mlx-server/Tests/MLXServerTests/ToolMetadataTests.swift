import MLXLMCommon
import XCTest

@testable import MLXServer

/// Checks what the chat template receives, through the library's own generator.
final class ToolMetadataTests: XCTestCase {
    private func rendered(_ message: ChatMessage, as role: Chat.Message.Role) -> [String: any Sendable] {
        DefaultMessageGenerator().generate(
            message: Chat.Message(
                role: role, content: message.content.textContent,
                tool: ModelRunner.toolMetadata(for: message)))
    }

    private func call(_ name: String, _ arguments: String, id: String = "call_1") -> ToolCallInfo {
        ToolCallInfo(id: id, type: "function", function: FunctionCall(name: name, arguments: arguments))
    }

    func testAssistantToolCallsReachTheTemplate() throws {
        let message = ChatMessage(
            role: "assistant", content: .string(""),
            tool_calls: [
                call("get_weather", #"{"city":"Oslo","days":3}"#),
                call("get_time", "{}", id: "call_2"),
            ])
        let calls = try XCTUnwrap(rendered(message, as: .assistant)["tool_calls"] as? [[String: any Sendable]])
        XCTAssertEqual(calls.map { $0["id"] as? String }, ["call_1", "call_2"])
        let function = try XCTUnwrap(calls[0]["function"] as? [String: any Sendable])
        XCTAssertEqual(function["name"] as? String, "get_weather")
        let arguments = try XCTUnwrap(function["arguments"] as? [String: any Sendable])
        XCTAssertEqual(arguments["city"] as? String, "Oslo")
        XCTAssertEqual(arguments["days"] as? Int, 3)
    }

    func testToolResultKeepsTheCallItAnswers() {
        let message = ChatMessage(role: "tool", content: .string("-7"), tool_call_id: "call_1")
        let result = rendered(message, as: .tool)
        XCTAssertEqual(result["role"] as? String, "tool")
        XCTAssertEqual(result["tool_call_id"] as? String, "call_1")
    }

    func testCallsWithUnreadableArgumentsAreKept() throws {
        let message = ChatMessage(
            role: "assistant", content: .string(""), tool_calls: [call("get_time", "not json")])
        let calls = try XCTUnwrap(rendered(message, as: .assistant)["tool_calls"] as? [[String: any Sendable]])
        XCTAssertEqual((calls[0]["function"] as? [String: any Sendable])?["name"] as? String, "get_time")
    }

    func testOrdinaryMessagesCarryNoToolMetadata() {
        XCTAssertNil(ModelRunner.toolMetadata(for: ChatMessage(role: "user", content: .string("Hi"))))
        XCTAssertNil(ModelRunner.toolMetadata(for: ChatMessage(role: "assistant", content: .string("Hi"))))
        XCTAssertNil(ModelRunner.toolMetadata(for: ChatMessage(role: "tool", content: .string("Hi"))))
    }
}
