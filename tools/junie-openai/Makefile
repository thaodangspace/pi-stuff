BIN := junie-openai

.PHONY: build run test it clean

build:
	go build -o $(BIN) .

run: build
	./$(BIN)

test:
	go test ./...

it:
	JUNIE_IT=1 go test -run RoundTrip -v

clean:
	rm -f $(BIN)
